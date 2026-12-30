import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { link, lstat, mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { curl } from './city.js'
import { errorCode } from './errors.js'
import type { LaunchRequest } from './internal.js'
import type { LicenseRoute } from './types.js'
import { host, isHost } from './host.js'
import { profileRoot } from './profile.js'

interface LaunchGrant {
  device: string
  origin: string
  viaProxy: boolean
  expires: number
  signature: string
}

export type Authorize = (
  challenge: string, build: string, request: Pick<LaunchRequest, 'profileId' | 'detached'>, target?: string
) => Promise<LaunchGrant>

async function installation() {
  const root = profileRoot()
  await mkdir(root, { recursive: true, mode: 0o700 })
  const info = await lstat(root)
  if (!info.isDirectory() || (process.platform !== 'win32' &&
      (info.uid !== process.geteuid?.() || (info.mode & 0o077)))) throw Error('INVALID_PROFILE_DIRECTORY')
  const file = path.join(root, '.orbi-device')
  let entry
  try { entry = await lstat(file) } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error
    // Atomic create-if-absent across concurrent Python and Node processes.
    const temp = file + '.' + randomBytes(16).toString('hex')
    await writeFile(temp, randomBytes(16).toString('hex'), { mode: 0o600, flag: 'wx' })
    try { await link(temp, file) }
    catch (e) { if (errorCode(e) !== 'EEXIST') throw e }
    finally { await unlink(temp) }
    entry = await lstat(file)
  }
  if (!entry.isFile() || entry.size !== 32) throw Error('INVALID_INSTALLATION')
  const id = await readFile(file, 'utf8')
  if (!/^[a-f0-9]{32}$/.test(id)) throw Error('INVALID_INSTALLATION')
  return id
}

export async function licenseOptions(
  key?: string, route?: LicenseRoute, proxyConfig?: string
): Promise<Authorize | null> {
  if (key === undefined && route === undefined) return null
  if (typeof key !== 'string' || !/^orbi_[0-9a-f]{64}$/.test(key)) throw TypeError('INVALID_LICENSE')
  const origin = process.env.ORBI_LICENSE_ORIGIN ?? 'https://api.orbibrowser.com'
  const local = /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin)
  if ((!local && !/^https:\/\/[a-zA-Z0-9.-]+(?::[1-9]\d{0,4})?$/.test(origin)) ||
      Number(origin.split(':')[2] ?? 443) > 65535) throw TypeError('INVALID_LICENSE_ORIGIN')
  if (route === 'proxy' && (!proxyConfig || local)) throw TypeError('INVALID_LICENSE_ROUTE')
  const via = local || route === 'direct' ? undefined : proxyConfig
  if (!host) throw Error('UNSUPPORTED_HOST')
  const device = await installation()
  return async (challenge, build, request, target = host!) => {
    if (!isHost(target)) throw Error("UNSUPPORTED_HOST")
    if (!/^[0-9a-f]{64}$/.test(challenge) || !/^\d+(?:\.\d+){4}$/.test(build)) throw Error('INVALID_GRANT')
    const scope = { challenge, device, host: target, build,
      profileId: request.profileId ?? '-', detached: !!request.detached }
    const config = [`header = "Authorization: Bearer ${key}"`,
      `data = ${JSON.stringify(JSON.stringify(scope))}`, ...(via ? [via] : [])].join('\n')
    const output = await new Promise<string>((resolve, reject) => {
      const fail = () => reject(Error('LICENSE_UNAVAILABLE'))
      const child = execFile(curl, ['-q', '--silent', '--proto', local ? '=http' : '=https',
        '--max-time', '7', '--max-filesize', '4096', '--noproxy', via ? '' : '*', '--config', '-',
        '--header', 'Content-Type: application/json', '--write-out', '%{http_code}', origin + '/v2/launch'],
      { timeout: 8000, windowsHide: true, maxBuffer: 4099 }, (err, data) => err ? fail() : resolve(data))
      child.stdin?.on('error', fail).end(config + '\n')
    })
    const result: { error?: unknown; expires?: unknown; signature?: unknown } | null = JSON.parse(output.slice(0, -3))
    if (!output.endsWith('200')) {
      if (typeof result?.error === 'string' &&
          ['INVALID_LICENSE', 'SUBSCRIPTION_INACTIVE', 'ACCOUNT_SUSPENDED', 'CONCURRENCY_LIMIT', 'INVALID_SCOPE'].includes(result.error)) {
        throw Error(result.error)
      }
      throw Error('LICENSE_UNAVAILABLE')
    }
    if (typeof result?.expires !== 'number' || !Number.isSafeInteger(result.expires) ||
        typeof result.signature !== 'string' ||
        !/^[a-f0-9]{128}$/.test(result.signature)) throw Error('INVALID_GRANT')
    return { device, origin, viaProxy: Boolean(via), expires: result.expires, signature: result.signature }
  }
}
