import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, rmdir, stat, unlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { curl } from './city.js'
import { cacheGuard, kernelDownloadSeconds } from './guard.js'
import { Progress, stage } from './progress.js'
import { errorCode } from './errors.js'
import { host } from './host.js'
import { compareVersions, selectRelease, type Release } from './releases.js'
import type { KernelOptions } from './types.js'

export { selectRelease } from './releases.js'

const run = promisify(execFile)
const win = process.platform === 'win32'

async function sha256(file: string) {
  const hash = createHash('sha256')
  for await (const data of createReadStream(file)) hash.update(data)
  return hash.digest('hex')
}

async function check(dir: string, item: Release) {
  const exe = path.join(dir, item.executable)
  if (!(await lstat(dir)).isDirectory() || !(await lstat(exe)).isFile() ||
      await realpath(exe) !== path.join(await realpath(dir), item.executable) ||
      (!win && !((await stat(exe)).mode & 0o100)) || await sha256(exe) !== item.executableSha256) {
    throw Error('INVALID_KERNEL_EXECUTABLE')
  }
  return exe
}

// Windows can report access denied while a competing process finishes deletion.
async function lockIO<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await work() }
    catch (error) {
      if (!win || attempt >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(errorCode(error) ?? '')) throw error
      await delay(25 * (attempt + 1))
    }
  }
}

const lookup = (file: string) => lockIO(() => lstat(file)).catch(error => {
  if (errorCode(error) !== 'ENOENT') throw error
})

// Each owner publishes a nonempty directory atomically. A late owner can
// remove only its own random marker, never another installer's lease.
async function release(lock: string, marker?: string) {
  try {
    if (marker) await lockIO(() => unlink(path.join(lock, marker)))
    await lockIO(() => rmdir(lock))
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(errorCode(error) ?? '')) throw error
  }
}

// Only pre-guard installers create these markers.
async function waitLegacy(dir: string) {
  const lock = dir + '.install-lock'
  const deadline = performance.now() + 930000
  while (!await lookup(dir)) {
    if (performance.now() >= deadline) throw Error('KERNEL_INSTALL_TIMEOUT')
    const info = await lookup(lock)
    if (!info) return
    if (!info.isDirectory()) {
      throw Error('INVALID_KERNEL_CACHE')
    } else if (Date.now() - info.mtimeMs > 900000) {
      const names = await lockIO(() => readdir(lock)).catch(e => { if (errorCode(e) !== 'ENOENT') throw e })
      if (!names) continue
      if (names.length > 1 || (names.length && !/^[a-f0-9]{32}$/.test(names[0]))) throw Error('INVALID_KERNEL_CACHE')
      // Recheck age after listing: the old lock may already have been replaced.
      const current = await lookup(lock)
      if (current?.isDirectory() && current.mtimeMs === info.mtimeMs) {
        await release(lock, names[0])
      }
      continue
    }
    await delay(150)
  }
  return undefined
}

export function cacheRoot() {
  const xdg = process.env.XDG_CACHE_HOME
  const root = process.env.ORBI_CACHE_ROOT ?? (win
    ? path.join(process.env.LOCALAPPDATA ?? '', 'OrbiBrowser', 'Cache')
    : process.platform === 'linux'
      ? path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), '.cache'), 'OrbiBrowser')
      : path.join(os.homedir(), 'Library', 'Caches', 'OrbiBrowser'))
  if (!path.isAbsolute(root) || root.split(/[\\/]/).includes('..')) throw Error('INVALID_KERNEL_CACHE')
  return root
}

async function cachedEntries(kernels: string) {
  let names
  try { names = await readdir(kernels) } catch (error) { if (errorCode(error) === 'ENOENT') return []; throw error }
  const entries = []
  for (const name of names) {
    const match = /^(.*)-(\d+\.\d+\.\d+\.\d+\.\d+)-([0-9a-f]{16})$/.exec(name)
    if (!match || match[1] !== host || !match[2].split('.').every(n => Number.isSafeInteger(Number(n)))) continue
    const info = await lookup(path.join(kernels, name))
    if (!info || !info.isDirectory()) continue
    entries.push({ name, version: match[2] })
  }
  return entries
}

// Listing cache directories is local only. Verify the executable on every install/reuse.
export async function listKernels(): Promise<string[]> {
  if (!host) throw Error('UNSUPPORTED_HOST')
  const root = cacheRoot()
  const kernels = path.join(root, 'kernels')
  for (const part of [root, kernels]) {
    const info = await lookup(part)
    if (!info) return []
    if (!info.isDirectory()) throw Error('INVALID_KERNEL_CACHE')
  }
  const entries = await cachedEntries(kernels)
  return [...new Set(entries.map(entry => entry.version))].sort((a, b) => compareVersions(b, a))
}

async function cleanupKernels(kernels: string, protectedName: string) {
  const entries = await cachedEntries(kernels)
  const majors = new Map<string, Set<string>>()
  for (const entry of entries) {
    const major = entry.version.split('.')[0]
    const versions = majors.get(major) ?? new Set<string>()
    versions.add(entry.version)
    majors.set(major, versions)
  }
  const keepVersions = new Set<string>()
  for (const versions of majors.values()) {
    const sorted = [...versions].sort((a, b) => compareVersions(b, a))
    for (const version of sorted.slice(0, 2)) keepVersions.add(version)
  }
  for (const entry of entries) {
    if (keepVersions.has(entry.version) || entry.name === protectedName) continue
    try { await rm(path.join(kernels, entry.name), { recursive: true, force: true, maxRetries: 4 }) }
    catch (error) { if (!['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(errorCode(error) ?? '')) throw error }
  }
}

/** Install or verify a native kernel and return its absolute executable path. */
export async function installKernel(selection?: KernelOptions): Promise<string> {
  return installRelease(await selectRelease(selection))
}

function download(item: Release, archive: string) {
  const protocols = item.local ? ['--noproxy', '*', '--proto', '=http'] : ['--proto', '=https']
  return new Promise<void>((resolve, reject) => {
    const fail = () => reject(Error('KERNEL_DOWNLOAD_FAILED'))
    // Private manifests may contain signed URLs. Keep the URL off the command line.
    const child = execFile(curl, ['-q', '--silent', '--fail', '--globoff', ...protocols,
      '--speed-limit', '1', '--speed-time', '120',
      '--max-time', String(kernelDownloadSeconds), '--max-filesize', String(item.bytes),
      '--output', archive, '--write-out', '%{http_code}', '--config', '-'],
    { windowsHide: true, timeout: (kernelDownloadSeconds + 5) * 1000 }, (error, status) => {
      if (error || status !== '200') fail()
      else resolve()
    })
    child.stdin?.on('error', fail).end(`url = ${JSON.stringify(item.url)}\n`)
  })
}

// Internal: keep a single validated manifest snapshot throughout a launch or upgrade.
export async function installRelease(item: Release): Promise<string> {
  const root = cacheRoot()
  const kernels = path.join(root, 'kernels')
  await mkdir(kernels, { recursive: true, mode: 0o700 })
  for (const part of [root, kernels]) if (!(await lstat(part)).isDirectory()) throw Error('INVALID_KERNEL_CACHE')
  const dir = path.join(kernels, `${host}-${item.version}-${item.sha256.slice(0, 16)}`)
  if (await lookup(dir)) {
    const exe = await check(dir, item)
    await cleanupKernels(kernels, path.basename(dir))
    return exe
  }
  const label = `kernel ${item.version} (${host})`
  const guard = await cacheGuard(path.join(root, '.' + path.basename(dir) + '.guard'), label, { kernel: true })
  if (!guard) throw Error('KERNEL_INSTALL_TIMEOUT')
  let staging
  try {
    await waitLegacy(dir)
    if (await lookup(dir)) {
      const exe = await check(dir, item)
      await cleanupKernels(kernels, path.basename(dir))
      return exe
    }
    staging = await mkdtemp(path.join(kernels, '.install-'))
    const archive = path.join(staging, 'kernel.zip')
    const unpacked = path.join(staging, 'bundle')
    await mkdir(unpacked, { mode: 0o700 })
    const progress = new Progress(label, item.bytes, guard.publish)
    await progress.track(archive, item.bytes, () => download(item, archive))
    stage('Verifying kernel archive')
    if ((await stat(archive)).size !== item.bytes ||
        await sha256(archive) !== item.sha256) throw Error('INVALID_KERNEL_ARCHIVE')
    stage('Extracting kernel')
    try {
      if (win) {
        if (!process.env.SystemRoot) throw Error('KERNEL_UNPACK_FAILED')
        await run(path.join(process.env.SystemRoot, 'System32', 'tar.exe'),
          ['-xf', archive, '-C', unpacked], { windowsHide: true, timeout: 240000 })
      } else if (process.platform === 'linux') await run('/usr/bin/unzip', ['-q', '-o', archive, '-d', unpacked], { timeout: 240000 })
      else await run('/usr/bin/ditto', ['-x', '-k', archive, unpacked], { timeout: 240000 })
    } catch {
      throw Error('KERNEL_UNPACK_FAILED')
    }
    await check(unpacked, item)
    try { await rename(unpacked, dir) }
    catch (error) { if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(errorCode(error) ?? '')) throw error }
    const exe = await check(dir, item)
    await cleanupKernels(kernels, path.basename(dir))
    stage('Kernel ready')
    return exe
  } finally {
    try { await guard.release() }
    finally { if (staging) await rm(staging, { recursive: true, force: true, maxRetries: 4 }) }
  }
}

export async function executable(selection?: KernelOptions, release?: Release): Promise<string> {
  const file = process.env.ORBI_EXECUTABLE_PATH
  if (file === undefined) return release ? installRelease(release) : installKernel(selection)
  if (selection && Object.keys(selection).length) throw Error('KERNEL_SELECTION_CONFLICT')
  if (!path.isAbsolute(file) || !(await stat(file)).isFile()) throw Error('INVALID_EXECUTABLE_PATH')
  return file
}
