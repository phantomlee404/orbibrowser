// Compile against the package's exported declarations, not the source modules.
import { connect, installKernel, launch } from 'orbibrowser'
import type { BrowserInstance, KernelOptions, LaunchOptions } from 'orbibrowser'
import type contract from '../contract/options.json'

type Contract = typeof contract
type Keys = keyof Contract['stableOptions'] | keyof Contract['runtime'] | keyof Contract['sdk']
// These contract fields are rejected by prepareLaunch; don't advertise them to consumers.
type Reserved = 'transparentProxy' | 'transparentProxyDns' | 'fakeShadowRoot'
  | 'humanize' | 'humanPreset' | 'humanConfig' | 'stealthArgs'
type Supported = Exclude<Keys, Reserved> | 'coreUrl' | 'profile' | 'detached' | 'seed'
type AssertNever<T extends never> = T
type Missing = AssertNever<Exclude<Supported, keyof LaunchOptions>>
type Extra = AssertNever<Exclude<keyof LaunchOptions, Supported>>

// Never start a browser if this compile-only fixture is executed accidentally.
async function checkAPI() {
  const kernel = { browserVersion: '159', releaseChannel: 'stable' } satisfies KernelOptions
  const options = {
    ...kernel, profile: 'example', detached: true, platform: 'macos', headless: true,
    startupUrls: ['https://example.com'], mediaDevices: { videoInput: 0 },
    geolocation: { latitude: 0, longitude: 0 }
  } as const satisfies LaunchOptions

  const executable: string = await installKernel(kernel)
  const latest: string = await installKernel()
  const instance: BrowserInstance = await launch(options)
  const temp: BrowserInstance = await launch()
  const attached: BrowserInstance = await connect(options.profile)
  const endpoint: string = attached.wsEndpoint
  const closed: Promise<void> = instance.close()

  // @ts-expect-error Detached launches need a persistent profile.
  launch({ detached: true })
  // @ts-expect-error A target platform is not a Node host identifier.
  launch({ platform: 'win32' })
  // @ts-expect-error Only the supported release channels are accepted.
  installKernel({ releaseChannel: 'nightly' })
  // @ts-expect-error Version selectors are strings.
  installKernel({ browserVersion: 159 })
  // @ts-expect-error Both coordinates are required.
  launch({ geolocation: { latitude: 20 } })
  // @ts-expect-error Proxy credentials must be supplied together.
  launch({ proxy: { server: 'http://proxy.example', username: 'example' } })
  // @ts-expect-error Profile names are strings.
  connect(42)
  // @ts-expect-error The browser endpoint is a string.
  const wrong: number = temp.wsEndpoint
}
