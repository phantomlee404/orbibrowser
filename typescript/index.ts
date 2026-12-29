import type { BrowserInstance, LaunchOptions } from './types.js'
import { coreLaunch, coreConnect, corePath } from './core.js'
import { prepareLaunch } from './prepare.js'
import { persistent } from './profile.js'
import { prepareRuntime } from './runtime.js'

export type * from './types.js'
export { installKernel } from './kernel.js'

export async function connect(profile: string): Promise<BrowserInstance> {
  return coreConnect(profile)
}

/** Launch a local browser. Sessions are temporary and headless by default. */
export async function launch({ profile, detached = false, ...options }: LaunchOptions = {}): Promise<BrowserInstance> {
  if (typeof detached !== 'boolean' || (detached && profile === undefined)) throw TypeError('INVALID_LIFECYCLE')
  corePath()
  const prepared = await prepareLaunch(options)
  if (profile !== undefined) await persistent(prepared, profile)
  const ready = await prepareRuntime(prepared, undefined, true)
  if (detached) ready.request.detached = true
  return coreLaunch(ready.executable, ready)
}
