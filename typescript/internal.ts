import type { Authorize } from './license.js'
import type { Geolocation, KernelOptions, ProfileSettings, RuntimeOptions } from './types.js'

export interface Observation {
  exitIp?: string
  countryCode?: string
  timezone?: string
  position?: Geolocation
}

export interface LaunchRequest {
  stableOptions: ProfileSettings
  runtime: Omit<RuntimeOptions, 'headless' | 'args' | 'extensionPaths' | 'startupUrls'>
  seed?: string
  observation: Observation
  profileId?: string
  detached?: boolean
}

export interface PreparedLaunch {
  headless: boolean
  request: LaunchRequest
  args: string[]
  startupUrls: readonly string[]
  kernel: KernelOptions
  authorize: Authorize | null
  directory?: string
  profile?: string
}
