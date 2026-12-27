import { readFileSync } from 'node:fs'

const contract = JSON.parse(readFileSync(new URL('../contract/options-v1.json', import.meta.url), 'utf8'))
const fields = new Map()
for (const [section, options] of Object.entries(contract)) {
  for (const [name, kind] of Object.entries(options)) fields.set(name, { section, kind })
}

const text = value => typeof value === 'string' && value.trim() !== '' && !value.includes('\0')
const object = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
const managed = /^--(?:fingerprint|user-data-dir|remote-debugging|type|fb-profile|orbibrowser-profile|orbi-|profile-directory)/i

function valid(kind, value) {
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
    case 'positiveNumber': return Number.isFinite(value) && value > 0 && value <= Number.MAX_SAFE_INTEGER
    case 'positiveInteger': return Number.isSafeInteger(value) && value > 0
    case 'nonnegativeInteger': return Number.isSafeInteger(value) && value >= 0
    default: return false
  }
}

function seed(value) {
  if (Number.isSafeInteger(value) && value >= 0) return value.toString(16).padStart(32, '0')
  if (typeof value === 'string' && /^[0-9a-fA-F]{32}$/.test(value)) return value.toLowerCase()
  throw new TypeError('invalid seed')
}

// Resolve missing values only after the kernel has acquired the profile lock.
export function normalizeOptions(options = {}) {
  if (!object(options)) throw new TypeError('expected options object')
  const request = { stableOptions: {}, runtime: {} }
  const sdk = {}
  for (const [name, value] of Object.entries(options)) {
    if (name === 'seed') {
      request.seed = seed(value)
      continue
    }
    const field = fields.get(name)
    if (!field) throw new TypeError(`unknown option: ${name}`)
    if (name === 'geolocation') {
      if (!object(value) || Object.keys(value).some(key => !Object.hasOwn(field.kind, key))) {
        throw new TypeError('invalid option: geolocation')
      }
      const position = {}
      for (const [key, { min, max, required }] of Object.entries(field.kind)) {
        const supplied = Object.hasOwn(value, key)
        if (!supplied && !required) continue
        const number = supplied ? value[key] : undefined
        if (!Number.isFinite(number) || number < min || number > max) {
          throw new TypeError(`invalid option: geolocation.${key}`)
        }
        position[key] = number
      }
      request.runtime.geolocation = position
      continue
    }
    if (name === 'mediaDevices') {
      if (!object(value)) throw new TypeError('invalid option: mediaDevices')
      const counts = {}
      const { fields, min, max } = field.kind
      for (const [key, count] of Object.entries(value)) {
        if (!fields.includes(key) || !Number.isSafeInteger(count) || count < min || count > max) {
          throw new TypeError(`invalid option: mediaDevices.${key}`)
        }
        counts[key] = count
      }
      if (Object.keys(counts).length) request.stableOptions.mediaDevices = counts
      continue
    }
    if (!valid(field.kind, value)) throw new TypeError(`invalid option: ${name}`)
    if (name === 'args' && value.some(arg => !/^--[a-z0-9][\w-]*(?:=|$)/i.test(arg) || managed.test(arg))) {
      throw new TypeError('invalid or managed argument')
    }
    const dest = field.section === 'sdk' ? sdk : request[field.section]
    dest[name] = value
  }
  const { webrtc } = request.stableOptions
  if (webrtc && webrtc !== 'custom' && Object.hasOwn(request.runtime, 'webrtcIp')) {
    throw new TypeError('webrtcIp requires custom WebRTC mode')
  }
  return { request, sdk }
}
