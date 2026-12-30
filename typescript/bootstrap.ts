import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { binary, notice } from './notice.js'
import path from 'node:path'
import { Progress } from './progress.js'
import { cacheGuard } from './guard.js'
import { host } from './host.js'

type Manifest = { protocol: number; version: string; targets: Record<string, { bytes: number; sha256: string }> }
export function manifest(): Manifest {
  return JSON.parse(readFileSync(new URL('../../contract/core.json', import.meta.url), 'utf8'))
}
const hash = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')
export async function installCore(data = manifest()) {
  const { version, protocol } = data
  if (protocol !== 1 || !/^\d+\.\d+\.\d+$/.test(version)) throw Error('INVALID_CORE_MANIFEST')
  if (!host || !data.targets[host]) throw Error('CORE_NOT_INSTALLED')
  const { bytes, sha256 } = data.targets[host]
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > 128 * 1024 ** 2 || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw Error('INVALID_CORE_MANIFEST')
  }
  const base = process.env.ORBI_CORE_BASE_URL ?? 'https://download.orbibrowser.com'
  if (base !== 'https://download.orbibrowser.com' && !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(base)) {
    throw Error('INVALID_CORE_ORIGIN')
  }
  const name = 'orbi-core-' + host + (process.platform === 'win32' ? '.exe' : '')
  const dir = path.dirname(binary())
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const st = await lstat(dir)
  if (!st.isDirectory() || process.platform !== 'win32' && (st.uid !== process.geteuid?.() || st.mode & 0o077)) {
    throw Error('INVALID_CORE_CACHE')
  }
  const target = binary()
  const guard = await cacheGuard(path.join(dir, '.guard'), 'Core', { kernel: true })
  if (!guard) throw Error('CORE_INSTALL_TIMEOUT')
  const tmp = path.join(dir, randomUUID() + '.part')
  try {
    const entry = await lstat(target).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e
    })
    if (entry) {
      if (!entry.isFile() || entry.nlink !== 1) throw Error('INVALID_CORE_CACHE')
      if (entry.size > 128 * 1024 ** 2) throw Error('INVALID_CORE_CACHE')
      const actual = hash(await readFile(target))
      const receipt = await readFile(path.join(dir, 'orbi.sha256'), 'ascii').catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOENT') throw e
      })
      if (entry.size === bytes && actual === sha256 || receipt?.trim() === actual) {
        if (process.platform !== 'win32') await chmod(target, 0o700)
        return target
      }
      if (receipt !== undefined) throw Error('CORE_INTEGRITY_FAILED')
    }
    const progress = new Progress('Core', bytes, guard.publish)
    const response = await fetch(base + '/core/' + version + '/' + name, {
      redirect: 'error', signal: AbortSignal.timeout(90000)
    }).catch(() => { throw Error('CORE_DOWNLOAD_FAILED') })
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel()
      throw Error('CORE_DOWNLOAD_FAILED')
    }
    const content = Buffer.allocUnsafe(bytes)
    let count = 0
    for await (const part of response.body) {
      if (count + part.length > bytes) throw Error('CORE_INTEGRITY_FAILED')
      content.set(part, count)
      count += part.length
      progress.advance(count)
    }
    if (count !== bytes || hash(content) !== sha256) throw Error('CORE_INTEGRITY_FAILED')
    await writeFile(tmp, content, { mode: 0o700, flag: 'wx', flush: true })
    await rename(tmp, target)
    notice(version)
    return target
  } finally {
    try { await rm(tmp, { force: true }) } finally { await guard.release() }
  }
}
