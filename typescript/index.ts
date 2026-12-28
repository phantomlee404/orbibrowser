import type { BrowserInstance, LaunchOptions } from './types.js'
import { prepareLaunch } from './prepare.js'
import { persistent } from './profile.js'
import { startCDP } from './cdp.js'
import { prefetchFonts } from './fonts.js'
import { prepareRuntime } from './runtime.js'

export type * from './types.js'
export { installKernel } from './kernel.js'
export { connect } from './cdp.js'

/** Launch a local browser. Sessions are temporary and headless by default. */
export async function launch({ profile, detached = false, ...options }: LaunchOptions = {}): Promise<BrowserInstance> {
  if (typeof detached !== 'boolean' || (detached && profile === undefined)) throw TypeError('INVALID_LIFECYCLE')
  const prepared = await prepareLaunch(options)
  if (profile !== undefined) await persistent(prepared, profile)
  const ready = await prepareRuntime(prepared)
  if (detached) ready.request.detached = true
  const instance = await startCDP(ready.executable, ready)
  prefetchFonts(ready.targetPlatform)
  return instance
}
