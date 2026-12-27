import { prepareLaunch } from './prepare.mjs'
import { persistent } from './profile.mjs'
import { startCDP } from './cdp.mjs'
import { prepareRuntime } from './runtime.mjs'

export { installKernel } from './kernel.mjs'
export { connect } from './cdp.mjs'

export async function launch({ profile, detached = false, ...options } = {}) {
  if (typeof detached !== 'boolean' || (detached && profile === undefined)) throw TypeError('INVALID_LIFECYCLE')
  const prepared = await prepareLaunch(options)
  if (profile !== undefined) await persistent(prepared, profile)
  await prepareRuntime(prepared)
  if (detached) prepared.request.detached = true
  return startCDP(prepared.executable, prepared)
}
