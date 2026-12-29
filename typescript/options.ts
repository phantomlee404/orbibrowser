import { readFileSync } from 'node:fs'
import type { KernelOptions, LicenseOptions, ProfileSettings, RuntimeOptions } from './types.js'

interface Range { min: number; max: number; required?: boolean }
interface Contract {
  stableOptions: Record<string, unknown> & { mediaDevices: Range & { fields: string[] } }
  runtime: Record<string, unknown> & { geolocation: Record<string, Range> }
  sdk: Record<string, unknown>
}
interface NormalizedRequest {
  stableOptions: ProfileSettings
  runtime: RuntimeOptions
  seed?: string
}

const contract: Contract = JSON.parse(readFileSync(new URL('../../contract/options.json', import.meta.url), 'utf8'))
if ((contract as Contract & {version:number}).version !== 1) throw Error("INVALID_OPTIONS_SCHEMA")
const fields = new Map<string, { section: keyof Contract; kind: unknown }>()
for (const section of ['stableOptions', 'runtime', 'sdk'] as const) {
  for (const [name, kind] of Object.entries(contract[section])) fields.set(name, { section, kind })
}

const text = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '' && !value.includes('\0')
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
const managed = /^--(?:fingerprint|user-data-dir|remote-debugging|type|fb-profile|orbibrowser-profile|orbi-|profile-directory)/i

function valid(kind: unknown, value: unknown) {
  if (Array.isArray(kind)) return kind.includes(value)
  switch (kind) {
    case 'boolean': return typeof value === 'boolean'
    case 'text': return text(value)
    case 'strings': return Array.isArray(value) && Array.from(value).every(text)
    case 'proxy':
      return text(value) || (object(value) && text(value.server) &&
        Object.entries(value).every(([k, v]) => ['server', 'username', 'password', 'bypass'].includes(k) &&
          typeof v === 'string' && !v.includes('\0')))
    case 'object': return object(value)
    case 'positiveNumber': return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= Number.MAX_SAFE_INTEGER
    case 'positiveInteger': return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    case 'nonnegativeInteger': return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    default: return false
  }
}

function seed(value: unknown) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value.toString(16).padStart(32, '0')
  if (typeof value === 'string' && /^[0-9a-fA-F]{32}$/.test(value)) return value.toLowerCase()
  throw new TypeError('invalid seed')
}

// Resolve missing values only after the kernel has acquired the profile lock.
export function normalizeOptions(options: unknown = {}) {
  if (!object(options)) throw new TypeError('expected options object')
  const request: NormalizedRequest = { stableOptions: {}, runtime: {} }
  const sdk: KernelOptions & LicenseOptions = {}
  for (const [name, value] of Object.entries(options)) {
    if (name === 'seed') {
      request.seed = seed(value)
      continue
    }
    const field = fields.get(name)
    if (!field) throw new TypeError(`unknown option: ${name}`)
    if (name === 'geolocation') {
      const ranges = contract.runtime.geolocation
      if (!object(value) || Object.keys(value).some(key => !Object.hasOwn(ranges, key))) {
        throw new TypeError('invalid option: geolocation')
      }
      const position: Record<string, number> = {}
      for (const [key, { min, max, required }] of Object.entries(ranges)) {
        const supplied = Object.hasOwn(value, key)
        if (!supplied && !required) continue
        const number = supplied ? value[key] : undefined
        if (typeof number !== 'number' || !Number.isFinite(number) || number < min || number > max) {
          throw new TypeError(`invalid option: geolocation.${key}`)
        }
        position[key] = number
      }
      request.runtime.geolocation = { latitude: position.latitude, longitude: position.longitude,
        ...(position.accuracy === undefined ? {} : { accuracy: position.accuracy }) }
      continue
    }
    if (name === 'mediaDevices') {
      if (!object(value)) throw new TypeError('invalid option: mediaDevices')
      const counts: Record<string, number> = {}
      const { fields: allowed, min, max } = contract.stableOptions.mediaDevices
      for (const [key, count] of Object.entries(value)) {
        if (!allowed.includes(key) || typeof count !== 'number' || !Number.isSafeInteger(count) || count < min || count > max) {
          throw new TypeError(`invalid option: mediaDevices.${key}`)
        }
        counts[key] = count
      }
      if (Object.keys(counts).length) request.stableOptions.mediaDevices = counts
      continue
    }
    if (!valid(field.kind, value)) throw new TypeError(`invalid option: ${name}`)
    if (name === 'args' && Array.isArray(value) && value.some((arg: string) =>
      !/^--[a-z0-9][\w-]*(?:=|$)/i.test(arg) || managed.test(arg))) {
      throw new TypeError('invalid or managed argument')
    }
    const dest = field.section === 'sdk' ? sdk : request[field.section]
    // Only keys present in the shared contract and validated above reach this write.
    Object.assign(dest, { [name]: value })
  }
  const { webrtc } = request.stableOptions
  if (webrtc && webrtc !== 'custom' && Object.hasOwn(request.runtime, 'webrtcIp')) {
    throw new TypeError('webrtcIp requires custom WebRTC mode')
  }
  return { request, sdk }
}
