import { lstat, readFile } from 'node:fs/promises'
import path from 'node:path'
import {
  isKernelMajor, isKernelVersion, kernelMajor, parseKernelVersion, readEnvironment,
  TARGET_PLATFORMS, writeEnvironment
} from './environment.mjs'
import { installRelease, selectRelease } from './kernel.mjs'
import { profilePath } from './profile.mjs'

async function sessionPid(directory) {
  try {
    const file = path.join(directory, '.orbi-session')
    const info = await lstat(file)
    if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) return null
    const record = JSON.parse(await readFile(file, 'utf8'))
    return Number.isSafeInteger(record.pid) && record.pid > 0 ? record.pid : null
  } catch {
    return null
  }
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true }
  catch (error) { return error.code === 'EPERM' }
}

export async function environmentInfo(name) {
  if (typeof name !== 'string') throw TypeError('INVALID_PROFILE_NAME')
  const directory = await profilePath(name, false).catch(error => {
    if (error.code === 'ENOENT') throw Error('PROFILE_NOT_FOUND')
    throw error
  })
  const metadata = await readEnvironment(directory)
  if (!metadata) throw Error('ENVIRONMENT_METADATA_MISSING')
  return { profile: name.normalize('NFC'), directory, ...metadata }
}

export async function upgradeEnvironment({ profile, kernel, releaseChannel = 'stable' } = {}) {
  if (typeof kernel !== 'string' || !(isKernelMajor(kernel) || isKernelVersion(kernel))) {
    throw TypeError('INVALID_KERNEL_VERSION')
  }
  if (!['stable', 'preview'].includes(releaseChannel)) throw Error('INVALID_RELEASE_CHANNEL')
  const info = await environmentInfo(profile)
  const current = parseKernelVersion(info.kernelVersion)
  const targetMajor = isKernelMajor(kernel) ? kernel : kernelMajor(kernel)
  if (Number(targetMajor) <= Number(current.major)) {
    throw Error(targetMajor === current.major ? 'KERNEL_UPGRADE_NOT_REQUIRED' : 'KERNEL_DOWNGRADE_NOT_ALLOWED')
  }
  const pid = await sessionPid(info.directory)
  if (pid && processAlive(pid)) throw Error('PROFILE_BUSY')
  const item = await selectRelease({ browserVersion: kernel, releaseChannel })
  if (Number(kernelMajor(item.version)) !== Number(targetMajor)) throw Error('INVALID_KERNEL_VERSION')
  const executable = await installRelease(item)
  const active = await sessionPid(info.directory)
  if (active && processAlive(active)) throw Error('PROFILE_BUSY')
  const environment = await writeEnvironment(info.directory, {
    targetPlatform: info.targetPlatform,
    kernelVersion: item.version
  })
  return {
    profile: info.profile,
    targetPlatform: environment.targetPlatform,
    from: info.kernelVersion,
    to: environment.kernelVersion,
    executable
  }
}
