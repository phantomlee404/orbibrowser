import { address } from './server.js'
import { createHash } from 'node:crypto'
import type { BrowserInstance, LaunchOptions } from './types.js'
import { coreLaunch, coreConnect, corePath } from './core.js'
import { prepareLaunch } from './prepare.js'
import { persistent } from './profile.js'
import { prepareRuntime } from './runtime.js'

export type * from './types.js'
export { installKernel } from './kernel.js'

export async function connect(profile: string, coreUrl?: string): Promise<BrowserInstance> {
  return coreConnect(profile, coreUrl)
}

/** Launch a local browser. Sessions are temporary and headless by default. */
export async function launch({ profile, coreUrl, detached = false, ...options }: LaunchOptions = {}): Promise<BrowserInstance> {
  if (typeof detached !== 'boolean' || (detached && profile === undefined)) throw TypeError('INVALID_LIFECYCLE')
  if (coreUrl !== undefined) {
    address(coreUrl)
    if (options.geoip || options.extensionPaths || options.browserVersion || options.releaseChannel) throw Error('SERVER_MANAGED_RESOURCE')
    const prepared = await prepareLaunch(options)
    if (profile !== undefined) {
      prepared.profile = profile.normalize('NFC')
      if (!prepared.profile) throw Error('INVALID_PROFILE_NAME')
      prepared.request.profileId = createHash('sha256').update(prepared.profile).digest('hex')
    }
    if (detached) prepared.request.detached = true
    return coreLaunch('', prepared, coreUrl)
  }
  corePath()
  const prepared = await prepareLaunch(options)
  if (profile !== undefined) await persistent(prepared, profile)
  const ready = await prepareRuntime(prepared, undefined, true)
  if (detached) ready.request.detached = true
  return coreLaunch(ready.executable, ready)
}
