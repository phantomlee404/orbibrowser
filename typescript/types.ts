/** The profile's target platform, independent of the host that runs Chromium. */
export type TargetPlatform = 'windows' | 'macos' | 'android'
export type ReleaseChannel = 'stable' | 'preview'
export type LicenseRoute = 'auto' | 'direct' | 'proxy'

export interface KernelOptions {
  /** Major (e.g. "159") or exact five-part version. Defaults to the newest compatible build. */
  browserVersion?: string
  /** Defaults to stable. Selection never falls back to a different channel. */
  releaseChannel?: ReleaseChannel
}

export interface Geolocation {
  latitude: number
  longitude: number
  /** Radius in meters. */
  accuracy?: number
}

export interface MediaDevices {
  videoInput?: number
  audioInput?: number
  audioOutput?: number
}

/** Use a fixed URL. Only HTTP(S) proxies accept credentials, supplied as a pair. */
export type ProxySettings = string | ({ server: string } & (
  | { username?: never; password?: never }
  | { username: string; password: string }
))

/** Settings saved with a named profile. Omit these when reopening it. */
export interface ProfileSettings {
  platform?: TargetPlatform
  platformVersion?: string
  gpuVendor?: string
  hardwareConcurrency?: number
  /** Memory in GiB. */
  deviceMemory?: number
  screenWidth?: number
  screenHeight?: number
  taskbarHeight?: number
  maxTouchPoints?: number
  mediaDevices?: MediaDevices
  locale?: string
  timezone?: string
  webrtc?: 'default' | 'custom' | 'disabled'
  noise?: boolean
  sapiVoices?: boolean
}

export interface RuntimeOptions {
  /** Defaults to true. */
  headless?: boolean
  proxy?: ProxySettings
  /** Window and presentation switches only. */
  args?: readonly string[]
  /** Absolute paths to unpacked extension directories. */
  extensionPaths?: readonly string[]
  /** Up to 16 HTTP(S) URLs or about:blank. */
  startupUrls?: readonly string[]
  userAgent?: string
  colorScheme?: 'light' | 'dark' | 'no-preference'
  /** Requires a fixed proxy and the optional GeoIP database reader. */
  geoip?: boolean
  geolocation?: Geolocation
  /** Only valid with custom WebRTC mode. */
  webrtcIp?: string
  allow3pCookies?: boolean
  searchEngine?: 'google' | 'bing' | 'duckduckgo' | 'baidu' | 'yahoo'
}

export interface LicenseOptions {
  /** Prefer the ORBI_LICENSE_KEY environment variable. */
  licenseKey?: string
  /** Defaults to auto. The proxy route requires a proxy. */
  licenseRoute?: LicenseRoute
}

/** Flat options for launch(). A detached browser requires a named profile. */
export type LaunchOptions = KernelOptions & LicenseOptions & ProfileSettings & RuntimeOptions & {
  coreUrl?: string
  /** A nonnegative safe integer or 32 hexadecimal digits. */
  seed?: number | string
} & (
  | { profile?: string; detached?: false }
  | {
      /** Profile name, not a filesystem path. */
      profile: string
      /** Keep the browser running after the caller exits. */
      detached?: boolean
    }
)

/** A running local browser, returned by launch() and connect(). */
export interface BrowserInstance {
  readonly pid: number
  readonly port: number
  readonly cdpUrl: string
  /** Pass to Playwright's chromium.connectOverCDP(). */
  readonly wsEndpoint: string
  /** Shut down the browser. This also closes a detached browser. */
  close(): Promise<void>
}
