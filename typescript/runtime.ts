import {
  defaultTargetPlatform, identityTargetPlatform, isKernelMajor, isKernelVersion, kernelMajor,
  kernelMismatch, legacyKernelVersion, readEnvironment, TARGET_PLATFORMS, writeEnvironment
} from './environment.js'
import type { PreparedLaunch } from './internal.js'
import type { ReleaseChannel } from './types.js'
import { coreCall } from './core.js'
import { executable, cacheRoot } from './kernel.js'
import { syncFonts, fontRoot } from './fonts.js'
import { compareVersions, selectRelease } from './releases.js'

async function requestedKernelVersion(selection: string, releaseChannel: ReleaseChannel) {
  try { return (await selectRelease({ browserVersion: selection, releaseChannel })).version }
  catch { return selection }
}

export async function prepareRuntime(prepared: PreparedLaunch, resolve = executable, shared = false) {
  const directory = prepared.directory
  const metadata = directory ? await readEnvironment(directory) : null
  const requestedPlatform = prepared.request.stableOptions.platform
  if (metadata) {
    if (requestedPlatform !== undefined && requestedPlatform !== metadata.targetPlatform) {
      throw Error('PROFILE_INPUT_MISMATCH')
    }
  }
  let targetPlatform = metadata?.targetPlatform ?? requestedPlatform
  if (!targetPlatform && directory) targetPlatform = await identityTargetPlatform(directory) ?? undefined
  if (!targetPlatform) targetPlatform = defaultTargetPlatform()
  if (!TARGET_PLATFORMS.includes(targetPlatform)) throw TypeError('INVALID_TARGET_PLATFORM')
  const legacy = !metadata && directory ? await legacyKernelVersion(directory) : undefined
  if (legacy === null) throw Error('ENVIRONMENT_METADATA_MISSING')
  const environmentMajor = metadata ? kernelMajor(metadata.kernelVersion) : legacy ? legacy.major : null
  const environmentDisplay = metadata ? metadata.kernelVersion : legacy ? legacy.version : null

  const fonts = () => shared ? coreCall('runtime.fonts', {
    root: fontRoot(), platform: targetPlatform,
    base: process.env.ORBI_FONT_BASE_URL ?? 'https://download.orbibrowser.com',
    prefetch: process.env.ORBI_PREFETCH_FONTS !== '0'
  }) : syncFonts({ platform: targetPlatform })
  const selection = prepared.kernel
  const requested = selection.browserVersion
  const channel = selection.releaseChannel ?? 'stable'

  const local = process.env.ORBI_EXECUTABLE_PATH !== undefined
  if (environmentDisplay && requested !== undefined) {
    if (!isKernelVersion(requested) && !isKernelMajor(requested)) throw TypeError('INVALID_KERNEL_VERSION')
    const requestedMajor = isKernelMajor(requested) ? requested : kernelMajor(requested)
    if (requestedMajor !== environmentMajor) {
      throw kernelMismatch(environmentDisplay,
        local ? requested : await requestedKernelVersion(requested, channel), prepared.profile)
    }
  }
  if (local) {
    const ready = Object.assign(prepared, { targetPlatform, executable: await resolve(selection) })
    await fonts()
    return ready
  }
  const item = await selectRelease({
    browserVersion: requested ?? environmentMajor ?? undefined, releaseChannel: channel
  })
  if (metadata && compareVersions(item.version, metadata.kernelVersion) < 0) {
    throw kernelMismatch(metadata.kernelVersion, item.version, prepared.profile)
  }
  // Do not advance profile metadata until the selected bundle has been verified.
  const ready = Object.assign(prepared, { targetPlatform, executable: shared
    ? await coreCall<string>('runtime.kernel', { root: cacheRoot(), item })
    : await resolve(selection, item) })
  prepared.kernel = { browserVersion: item.version, releaseChannel: channel }
  if (directory) {
    const next = { targetPlatform, kernelVersion: item.version }
    if (!metadata || metadata.targetPlatform !== next.targetPlatform ||
        metadata.kernelVersion !== next.kernelVersion) {
      await writeEnvironment(directory, next)
    }
  }
  await fonts()
  return ready
}
