import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { errorCode } from './errors.js'
import type { TargetPlatform } from './types.js'

export interface Environment {
  version: 1
  targetPlatform: TargetPlatform
  kernelVersion: string
}

export const ENVIRONMENT_FILE = '.orbi-environment.json'
export const TARGET_PLATFORMS: readonly TargetPlatform[] = ['windows', 'macos', 'android']
const kernelVersionPattern = /^\d+\.\d+\.\d+\.\d+\.\d+$/

export function isTargetPlatform(value: unknown): value is TargetPlatform {
  return TARGET_PLATFORMS.some(platform => platform === value)
}

export function parseKernelVersion(value: unknown) {
  if (typeof value !== 'string' || !kernelVersionPattern.test(value)) throw TypeError('INVALID_KERNEL_VERSION')
  const parts = value.split('.').map(Number)
  if (!parts.every(Number.isSafeInteger)) throw TypeError('INVALID_KERNEL_VERSION')
  return { value, major: String(parts[0]), parts }
}

export function kernelMajor(value: string) {
  return parseKernelVersion(value).major
}

export function isKernelVersion(value: unknown) {
  return typeof value === 'string' && kernelVersionPattern.test(value)
}

export function isKernelMajor(value: unknown) {
  return typeof value === 'string' && /^\d+$/.test(value)
}

export function fontPlatform(value: TargetPlatform) {
  if (value === 'windows') return 'windows'
  if (value === 'macos') return 'mac'
  if (value === 'android') return 'android'
  throw TypeError('INVALID_TARGET_PLATFORM')
}

export function defaultTargetPlatform(): TargetPlatform {
  return process.platform === 'darwin' ? 'macos' : 'windows'
}

function validateEnvironment(record: unknown): Environment {
  if (!record || typeof record !== 'object' || Array.isArray(record) ||
      Object.getPrototypeOf(record) !== Object.prototype ||
      Object.keys(record).length !== 3 || !('version' in record) || record.version !== 1 ||
      !('targetPlatform' in record) || !isTargetPlatform(record.targetPlatform) ||
      !('kernelVersion' in record) || typeof record.kernelVersion !== 'string' || !isKernelVersion(record.kernelVersion)) {
    throw Error('INVALID_ENVIRONMENT_METADATA')
  }
  return { version: 1, targetPlatform: record.targetPlatform, kernelVersion: record.kernelVersion }
}

export function environmentPath(directory: string) {
  return path.join(directory, ENVIRONMENT_FILE)
}

export async function readEnvironment(directory: string): Promise<Environment | null> {
  const file = environmentPath(directory)
  const info = await lstat(file).catch(error => { if (errorCode(error) === 'ENOENT') return null; throw error })
  if (!info) return null
  if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > 4096) {
    throw Error('INVALID_ENVIRONMENT_METADATA')
  }
  let record: unknown
  try { record = JSON.parse(await readFile(file, 'utf8')) }
  catch { throw Error('INVALID_ENVIRONMENT_METADATA') }
  return validateEnvironment(record)
}

export async function writeEnvironment(directory: string, record: Omit<Environment, 'version'>) {
  const value = validateEnvironment({ version: 1, ...record })
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const dir = await lstat(directory)
  if (!dir.isDirectory() || dir.isSymbolicLink()) throw Error('INVALID_PROFILE_DIRECTORY')
  // Remove stale temp files left by an interrupted metadata write.
  for (const name of await readdir(directory)) {
    if (name.startsWith(`${ENVIRONMENT_FILE}.`) && name.endsWith('.tmp')) {
      await unlink(path.join(directory, name)).catch(() => {})
    }
  }
  const target = environmentPath(directory)
  const existing = await lstat(target).catch(error => { if (errorCode(error) === 'ENOENT') return null; throw error })
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw Error('INVALID_ENVIRONMENT_METADATA')
  const temp = `${target}.${randomBytes(8).toString('hex')}.tmp`
  try {
    await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
    await rename(temp, target)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
  return value
}

// Existing profiles created before environment metadata existed can recover the
// target platform from the kernel-owned identity record. Do not use this to
// bypass a damaged identity; the kernel remains the source of truth.
export async function identityTargetPlatform(directory: string): Promise<TargetPlatform | null> {
  const file = path.join(directory, '.orbi-identity')
  const info = await lstat(file).catch(error => { if (errorCode(error) === 'ENOENT') return null; throw error })
  if (!info) return null
  if (!info.isFile() || info.isSymbolicLink() || info.size <= 64 || info.size > 65536) {
    throw Error('PROFILE_IDENTITY_INVALID')
  }
  const bytes = await readFile(file)
  const digest = bytes.subarray(0, 64).toString('ascii')
  if (!/^[0-9a-f]{64}$/.test(digest) ||
      createHash('sha256').update(bytes.subarray(64)).digest('hex') !== digest) {
    throw Error('PROFILE_IDENTITY_INVALID')
  }
  let record: { stableOptions?: { platform?: unknown } } | null
  try { record = JSON.parse(bytes.subarray(64).toString('utf8')) }
  catch { throw Error('PROFILE_IDENTITY_INVALID') }
  const platform = record?.stableOptions?.platform
  return isTargetPlatform(platform) ? platform : null
}

// Profiles created before .orbi-environment.json existed can recover their
// major line from the Chromium "Last Version" file. undefined means no
// identity exists; null means an identity exists without a usable version.
export async function legacyKernelVersion(directory: string) {
  const identity = await lstat(path.join(directory, '.orbi-identity'))
    .catch(error => { if (errorCode(error) === 'ENOENT') return null; throw error })
  if (!identity) return undefined
  const file = path.join(directory, 'Last Version')
  const info = await lstat(file).catch(error => { if (errorCode(error) === 'ENOENT') return null; throw error })
  if (!info || !info.isFile() || info.isSymbolicLink() || info.size > 64) return null
  const text = (await readFile(file, 'utf8')).trim()
  const match = /^(\d+)\.\d+\.\d+\.\d+$/.exec(text)
  return match ? { major: match[1], version: text } : null
}

export function kernelMismatch(environmentVersion: string, requestedVersion: string, profile?: string) {
  const newerMajor = Number(requestedVersion.split('.')[0]) > Number(environmentVersion.split('.')[0])
  const advice = newerMajor
    ? `Run "orbi upgrade ${profile ?? '<profile>'} --kernel ${requestedVersion}" before launching.`
    : 'Use a matching or newer build in the same major line. Profile downgrades are not supported.'
  const error = Error(`ENV_KERNEL_MISMATCH: environment kernel ${environmentVersion}, requested kernel ${requestedVersion}. ${advice}`)
  return Object.assign(error, { code: 'ENV_KERNEL_MISMATCH' })
}
