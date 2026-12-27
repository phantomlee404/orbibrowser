import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { gunzipSync } from 'node:zlib'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { curl } from './city.mjs'
import { defaultTargetPlatform, fontPlatform, TARGET_PLATFORMS } from './environment.mjs'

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

function isFontFilename(name) {
  if (typeof name !== 'string' || name.length === 0 || Buffer.byteLength(name) > 255 ||
      !/^[A-Za-z0-9][A-Za-z0-9 _.-]*$/.test(name)) return false
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return false
  if (!['.ttf', '.otf', '.ttc', '.otc'].includes(name.slice(dot).toLowerCase())) return false
  const stem = name.slice(0, name.indexOf('.')).replace(/ +$/, '').toUpperCase()
  return !['CON', 'PRN', 'AUX', 'NUL'].includes(stem) && !/^(?:COM|LPT)[1-9]$/.test(stem)
}

function validName(value) {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 1024 &&
    value === value.trim() && !/[\x00-\x1f\x7f]/.test(value)
}

function validateFaces(faces) {
  if (!Array.isArray(faces) || faces.length === 0 || faces.length > MAX_FACES) throw Error('INVALID_FONT_CATALOG')
  const indexes = new Set()
  for (const face of faces) {
    if (!face || typeof face !== 'object' || Array.isArray(face) ||
        Object.keys(face).sort().join(',') !== faceKeys.join(',') ||
        !Number.isSafeInteger(face.index) || face.index < 0 || face.index > 65535 ||
        indexes.has(face.index) || !validName(face.family) || !validName(face.fullName) ||
        !validName(face.postScriptName)) throw Error('INVALID_FONT_CATALOG')
    indexes.add(face.index)
  }
}

export function parseCatalog(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 18 || bytes.length > MAX_CATALOG_COMPRESSED ||
      bytes[0] !== 0x1f || bytes[1] !== 0x8b) throw Error('INVALID_FONT_CATALOG')
  let text
  try { text = gunzipSync(bytes, { maxOutputLength: MAX_CATALOG_JSON }).toString('utf8') }
  catch { throw Error('INVALID_FONT_CATALOG') }
  let value
  try { value = JSON.parse(text) } catch { throw Error('INVALID_FONT_CATALOG') }
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== catalogKeys.join(',') ||
      !Number.isSafeInteger(value.version) || value.version <= 0 ||
      !Array.isArray(value.files) || value.files.length === 0 || value.files.length > MAX_FILES) {
    throw Error('INVALID_FONT_CATALOG')
  }
  const names = new Set()
  let total = 0
  const files = []
  for (const entry of value.files) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
        Object.keys(entry).sort().join(',') !== entryKeys.join(',') ||
        !isFontFilename(entry.name) || !Number.isSafeInteger(entry.sizeBytes) ||
        entry.sizeBytes < 12 || entry.sizeBytes > MAX_FILE_SIZE ||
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

export async function fileDigest(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

async function matchesFile(file, entry) {
  const info = await lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error })
  if (!info || !info.isFile() || info.isSymbolicLink() || info.size !== entry.sizeBytes) return false
  return await fileDigest(file) === entry.sha256
}

async function readLocalCatalog(file) {
  try {
    const info = await lstat(file)
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_CATALOG_COMPRESSED) return null
    return parseCatalog(await readFile(file))
  } catch {
    return null
  }
}

async function catalogFilesMatch(directory, catalog) {
  for (const entry of catalog.files) {
    if (!await matchesFile(path.join(directory, entry.name), entry)) return false
  }
  return true
}

function protocolArgs(local) {
  return local ? ['--noproxy', '*', '--proto', '=http'] :
    ['--location', '--max-redirs', '4', '--proto', '=https', '--proto-redir', '=https']
}

async function download(url, destination, maxBytes, local, timeout) {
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

async function acquireLock(directory) {
  const file = path.join(directory, '.sync-lock')
  const owner = randomBytes(16).toString('hex')
  const deadline = performance.now() + 180000
  for (;;) {
    try {
      const handle = await open(file, 'wx', 0o600)
      await handle.writeFile(owner)
      await handle.close()
      return async () => {
        try { if (await readFile(file, 'utf8') === owner) await unlink(file) } catch {}
      }
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      if (performance.now() >= deadline) throw Error('FONT_SYNC_TIMEOUT')
      const info = await lstat(file).catch(() => null)
      if (!info) continue
      if (!info.isFile() || info.isSymbolicLink()) throw Error('INVALID_FONT_ROOT')
      if (Date.now() - info.mtimeMs > 600000) await unlink(file).catch(() => {})
      else await delay(100)
    }
  }
}

async function ensureDirectory(directory, mode = 0o700) {
  await mkdir(directory, { recursive: true, mode })
  const info = await lstat(directory)
  if (!info.isDirectory() || info.isSymbolicLink()) throw Error('INVALID_FONT_ROOT')
}

async function removeFileIfPresent(file) {
  const info = await lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error })
  if (!info) return
  if (!info.isFile() || info.isSymbolicLink()) throw Error('INVALID_FONT_PACK')
  await unlink(file)
}

export async function syncFonts({ platform = defaultTargetPlatform(), root = fontRoot() } = {}) {
  if (!TARGET_PLATFORMS.includes(platform)) throw TypeError('INVALID_TARGET_PLATFORM')
  const folder = fontPlatform(platform)
  if (!path.isAbsolute(root) || root.split(/[\\/]/).includes('..')) throw Error('INVALID_FONT_ROOT')
  await ensureDirectory(root)
  const directory = path.join(root, folder)
  await ensureDirectory(directory)
  const { origin, local } = baseUrl()
  const catalogUrl = `${origin}/fonts/${folder}/catalog`
  const unlock = await acquireLock(directory)
  try {
    const catalogPath = path.join(directory, 'catalog')
    const catalogTemp = path.join(directory, `.catalog.${randomBytes(8).toString('hex')}.download`)
    let fetched
    try {
      await removeFileIfPresent(catalogTemp)
      await download(catalogUrl, catalogTemp, MAX_CATALOG_COMPRESSED, local, 30)
      const bytes = await readFile(catalogTemp)
      fetched = { bytes, catalog: parseCatalog(bytes) }
    } catch (error) {
      await removeFileIfPresent(catalogTemp).catch(() => {})
      if (error.message === 'INVALID_FONT_CATALOG') throw error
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
    const pending = []
    for (const entry of fetched.catalog.files) {
      if (await matchesFile(path.join(directory, entry.name), entry)) continue
      const target = path.join(directory, entry.name)
      const temp = `${target}.new`
      await removeFileIfPresent(temp)
      await download(`${origin}/fonts/${folder}/objects/${entry.sha256}`, temp,
        entry.sizeBytes, local, 120)
      const info = await lstat(temp)
      if (!info.isFile() || info.isSymbolicLink() || info.size !== entry.sizeBytes ||
          await fileDigest(temp) !== entry.sha256) {
        await removeFileIfPresent(temp).catch(() => {})
        throw Error('INVALID_FONT_FILE')
      }
      pending.push({ entry, target, temp, old: `${target}.old` })
    }
    for (const item of pending) {
      await removeFileIfPresent(item.old)
      const exists = await lstat(item.target).catch(error => { if (error.code === 'ENOENT') return null; throw error })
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
    return {
      updated: pending.length > 0 || !sameCatalog,
      offline: false,
      version: fetched.catalog.version,
      files: fetched.catalog.files.length,
      downloaded: pending.length
    }
  } finally {
    await unlock()
  }
}
