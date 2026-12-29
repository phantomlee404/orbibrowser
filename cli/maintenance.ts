import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readFile, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { manifest } from '../typescript/bootstrap.js'
import { coreCall, corePath } from '../typescript/core.js'
import { geoRoot, curl } from '../typescript/city.js'
import { fontPlatform, TARGET_PLATFORMS } from '../typescript/environment.js'
import { cacheGuard } from '../typescript/guard.js'
import { fontRoot } from '../typescript/fonts.js'
import { host } from '../typescript/host.js'
import { cacheRoot, listKernels, selectRelease } from '../typescript/kernel.js'
import { compareVersions } from '../typescript/releases.js'

const coreRoot = () => path.join(os.homedir(), '.orbibrowser/core/v1')
const age = 30 * 86400000
const info = (file: string) => lstat(file).catch((err: NodeJS.ErrnoException) => {
  if (err.code !== 'ENOENT') throw err
  return undefined
})

async function dirs(parent: string) {
  if (!(await info(parent))?.isDirectory()) return []
  return (await readdir(parent, {withFileTypes:true})).filter(e => e.isDirectory()).map(e => e.name)
}

export async function doctor() {
  const pin = manifest()
  const local = corePath()
  const executable = process.env.ORBI_EXECUTABLE_PATH
  const core = local ? 'local' : host && pin.targets[host] ? 'pinned' : 'missing'
  const kernel = executable === undefined ? 'managed'
    : path.isAbsolute(executable) && (await info(executable))?.isFile() ? 'local' : 'invalid'
  const systemCurl = !!(await info(curl))?.isFile() || !!(await info(curl))?.isSymbolicLink()
  const ok = !!host && core !== 'missing' && kernel !== 'invalid' && systemCurl
  return {ok, host, core, sdkCoreVersion:pin.version, protocol:pin.protocol, kernel, systemCurl}
}

export async function inventory() {
  const versions = (await dirs(coreRoot())).filter(v => /^\d+\.\d+\.\d+$/.test(v))
  const fonts = []
  for (const platform of TARGET_PLATFORMS) {
    if ((await info(path.join(fontRoot(), fontPlatform(platform), 'catalog')))?.isFile()) fonts.push(platform)
  }
  const geo = await info(path.join(geoRoot(), 'geoip', 'GeoLite2-City.cache'))
  return {host, coreVersions:versions.sort(), kernels:await listKernels(), fontCatalogs:fonts, geoipCached:!!geo?.isFile()}
}

type Candidate = {kind:'core'|'kernel'; version:string; file:string; guard:string; identity:string}

async function eligible(candidate: Candidate) {
  const {kind,file,identity} = candidate
  const st = await info(file)
  if (!st || Date.now()-st.mtimeMs < age) return false
  if (kind === 'kernel') {
    const marker = path.join(file, '.orbi-bundle')
    const record = st.isDirectory() && await info(marker)
    return !!record && record.isFile() && record.size <= 256 &&
      await readFile(marker,'utf8') === identity
  }
  if (!st.isFile() || st.nlink !== 1 || st.size > 128*1024*1024 || path.resolve(process.env.ORBI_CORE_PATH ?? '') === file) return false
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex') === identity
}

// Opt-in, offline maintenance. Never recurse into user profiles, font packs or arbitrary roots.
export async function prune(apply: boolean) {
  if (!host) throw Error('UNSUPPORTED_HOST')
  const candidates: Candidate[] = []
  const versions = (await dirs(coreRoot())).filter(v => /^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(v))
    .sort((a,b) => b.localeCompare(a,'en',{numeric:true}))
  for (const version of versions.slice(2)) {
    if (version === manifest().version) continue
    const root = path.join(coreRoot(),version)
    for (const digest of await dirs(root)) {
      if (!/^[a-f0-9]{64}$/.test(digest)) continue
      const dir = path.join(root,digest)
      const file = path.join(dir,'orbi-core-'+host+(process.platform === 'win32'?'.exe':''))
      candidates.push({kind:'core',version,file,guard:path.join(dir,'.guard'),identity:digest})
    }
  }
  const kernels = await listKernels()
  const retained = new Map<string,number>()
  const parent = path.join(cacheRoot(),'kernels')
  const names = await dirs(parent)
  for (const version of kernels.sort((a,b) => compareVersions(b,a))) {
    const major = version.split('.')[0]
    const count = retained.get(major) ?? 0
    retained.set(major,count+1)
    if (count < 2) continue
    const prefix = host+'-'+version+'-'
    for (const name of names) {
      if (!name.startsWith(prefix) || !/^[0-9a-f]{16}$/.test(name.slice(prefix.length))) continue
      const file = path.join(parent,name)
      if (process.env.ORBI_EXECUTABLE_PATH?.startsWith(file+path.sep)) continue
      candidates.push({kind:'kernel',version,file,guard:path.join(cacheRoot(),'.'+name+'.guard'),identity:name})
    }
  }
  const result = []
  for (const item of candidates) {
    if (!await eligible(item)) continue
    if (apply) {
      const lock = await cacheGuard(item.guard,'Cache',{background:true,kernel:true})
      if (!lock) continue
      try {
        if (!await eligible(item)) continue
        await rm(item.file,{recursive:item.kind==='kernel'})
      } finally { await lock.release() }
    }
    result.push({kind:item.kind,version:item.version})
  }
  return {apply, entries:result}
}

export async function prefetch(browserVersion:string|undefined, releaseChannel:string|undefined, platform:string) {
  const item = await selectRelease({browserVersion, releaseChannel})
  await coreCall('runtime.kernel',{root:cacheRoot(),item})
  await coreCall('runtime.fonts',{root:fontRoot(),platform,prefetch:false,
    base:process.env.ORBI_FONT_BASE_URL ?? 'https://download.orbibrowser.com'})
  return {version:item.version,platform}
}
