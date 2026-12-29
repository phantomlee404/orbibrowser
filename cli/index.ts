#!/usr/bin/env node
import { createInterface } from 'node:readline/promises'
import { setTimeout as pause } from 'node:timers/promises'
import { doctor, inventory, prefetch, prune } from './maintenance.js'
import { host } from '../typescript/host.js'
import { installRelease, listKernels, selectRelease } from '../typescript/kernel.js'
import { environmentInfo, upgradeEnvironment } from '../typescript/upgrade.js'
import { syncFonts } from '../typescript/fonts.js'
import { errorCode } from '../typescript/errors.js'
import { defaultTargetPlatform, isTargetPlatform, TARGET_PLATFORMS } from '../typescript/environment.js'
import { installCore } from '../typescript/bootstrap.js'
import { coreCall } from '../typescript/core.js'

const help = `Usage:
  orbi doctor
  orbi cache list
  orbi cache clean [apply]
  orbi prefetch [major|version] [--channel stable|preview] [--platform windows|macos|android]
  orbi core status
  orbi core install [version]
  orbi core check-update
  orbi core update
  orbi core rollback
  orbi install [major|version] [--channel stable|preview]
  orbi list
  orbi upgrade [--channel stable|preview]
  orbi info <profile>
  orbi upgrade <profile> --kernel <major|version> [--channel stable|preview]
  orbi fonts sync [--platform windows|macos|android]

Install defaults to the newest native build, or the newest patch of a major.
List shows cached versions offline. Upgrade without a profile installs the latest
native build without changing existing profiles.

Environment metadata lives in <profile user-data-dir>/.orbi-environment.json.
The orbi CLI manages kernels and environment version upgrades; the orbibrowser
library remains the embedded SDK for launching browsers.`

function parseArgs(argv: string[]) {
  if (argv.some(arg => arg.startsWith('--') && arg.includes('='))) throw Error('UNKNOWN_OPTION')
  const [command, ...rest] = argv
  const positional: string[] = []
  const flags: Record<string, string | undefined> = Object.create(null)
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (!arg.startsWith('--')) { positional.push(arg); continue }
    const key = arg.slice(2)
    if (!['channel', 'platform', 'kernel'].includes(key)) throw Error('UNKNOWN_OPTION')
    if (Object.hasOwn(flags, key)) throw Error(`DUPLICATE_OPTION: --${key}`)
    const value = rest[i + 1]
    if (value === undefined || value.startsWith('--')) throw Error(`MISSING_FLAG_VALUE: --${key}`)
    flags[key] = value
    i++
  }
  return { command, positional, flags }
}

type Plan = {current:string;target:string;change:boolean;tasks:number;review?:string}
async function changeCore(action:string,version?:string) {
  console.error('Checking signed Core releases…')
  const plan = await coreCall<Plan>('core.prepare',{action,version})
  if (!plan.review) { console.log(JSON.stringify(plan)); return }
  if (plan.tasks) {
    console.error('Switching Core ' + plan.current + ' → ' + plan.target + ' will close ' + plan.tasks +
      ' managed browser task(s), including other terminals. Detached browsers are not affected.')
    if (!process.stdin.isTTY || !process.stderr.isTTY) throw Error('CONFIRMATION_REQUIRED')
    const prompt = createInterface({input:process.stdin,output:process.stderr})
    try {
      if ((await prompt.question('Close these browsers and restart Core? [y/N] ')).trim().toLowerCase() !== 'y') {
        console.error('Cancelled.'); return
      }
    } finally { prompt.close() }
  }
  await coreCall('core.apply',{review:plan.review,confirmed:plan.tasks>0})
  for(let i=0;i<15;i++){
    await pause(300)
    const info=await coreCall<{version:string}>('core.status',{}).catch(()=>null)
    if(info?.version===plan.target){ console.log(JSON.stringify(info));return }
  }
  throw Error('CORE_SWITCH_UNCONFIRMED')
}

async function main() {
  const { command, positional, flags } = parseArgs(process.argv.slice(2))
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(help)
    return
  }
  const allowed = command === 'prefetch' ? ['channel','platform']
    : command === 'install' ? ['channel']
    : command === 'upgrade' ? (positional.length ? ['kernel', 'channel'] : ['channel'])
      : command === 'fonts' ? ['platform'] : []
  if (Object.keys(flags).some(key => !allowed.includes(key))) throw Error('UNKNOWN_OPTION')
  if (command === 'doctor' && !positional.length) {
    const report = await doctor()
    console.log(JSON.stringify(report))
    if (!report.ok) process.exitCode = 1
    return
  }
  if (command === 'cache') {
    if (positional.length === 1 && positional[0] === 'list') console.log(JSON.stringify(await inventory()))
    else if (positional[0] === 'clean' && (positional.length === 1 || positional.length === 2 && positional[1] === 'apply')) {
      console.log(JSON.stringify(await prune(positional.length === 2)))
    } else throw Error('USAGE: orbi cache list | clean [apply]')
    return
  }
  if (command === 'prefetch') {
    if (positional.length > 1) throw Error('USAGE: orbi prefetch [major|version]')
    const platform = flags.platform ?? defaultTargetPlatform()
    if (!isTargetPlatform(platform)) throw Error('INVALID_TARGET_PLATFORM')
    console.log(JSON.stringify(await prefetch(positional[0], flags.channel, platform)))
    return
  }
  if (command === 'core') {
    if (positional.length === 1 && positional[0] === 'install') {
      console.log(await installCore())
      return
    }
    if (positional.length === 1 && positional[0] === 'status') {
      console.log(JSON.stringify(await coreCall('core.status', {})))
      return
    }
    const [action,version] = positional
    if (!action || !['check-update','update','install','rollback'].includes(action)
        || (action === 'install' ? positional.length !== 2 || !/^\d+\.\d+\.\d+$/.test(version ?? '') : positional.length !== 1)) {
      throw Error('USAGE: orbi core status | check-update | update | install [version] | rollback')
    }
    await changeCore(action,version)
    return
  }
  if (command === 'list') {
    if (positional.length) throw Error('USAGE: orbi list')
    const versions = await listKernels()
    console.log(`host: ${host}`)
    console.log(versions.length ? versions.join('\n') : 'No cached kernels.')
    return
  }
  if (command === 'install' || (command === 'upgrade' && !positional.length)) {
    if (positional.length > 1) throw Error('USAGE: orbi install [major|version] [--channel stable|preview]')
    const item = await selectRelease({ browserVersion: positional[0], releaseChannel: flags.channel })
    const executable = await installRelease(item)
    console.log(`host: ${item.host}`)
    console.log(`kernel: ${item.version} (${item.channel})`)
    console.log(`executable: ${executable}`)
    return
  }
  if (command === 'info') {
    if (positional.length !== 1 || Object.keys(flags).length) throw Error('USAGE: orbi info <profile>')
    const info = await environmentInfo(positional[0])
    console.log(`profile: ${info.profile}`)
    console.log(`targetPlatform: ${info.targetPlatform}`)
    console.log(`kernelVersion: ${info.kernelVersion}`)
    console.log(`directory: ${info.directory}`)
    return
  }
  if (command === 'upgrade') {
    if (positional.length !== 1 || !flags.kernel) throw Error('USAGE: orbi upgrade <profile> --kernel <major|version>')
    const result = await upgradeEnvironment({
      profile: positional[0], kernel: flags.kernel, releaseChannel: flags.channel ?? 'stable'
    })
    console.log(`profile: ${result.profile}`)
    console.log(`targetPlatform: ${result.targetPlatform}`)
    console.log(`kernel: ${result.from} -> ${result.to}`)
    console.log(`executable: ${result.executable}`)
    return
  }
  if (command === 'fonts' && positional[0] === 'sync') {
    if (positional.length !== 1) throw Error('USAGE: orbi fonts sync [--platform windows|macos|android]')
    let platforms = TARGET_PLATFORMS
    if (flags.platform) {
      if (!isTargetPlatform(flags.platform)) throw Error('INVALID_TARGET_PLATFORM')
      platforms = [flags.platform]
    }
    for (const platform of platforms) {
      const result = await syncFonts({ platform })
      console.log(`${platform}: version ${result.version}, ${result.files} files, downloaded ${result.downloaded}${result.offline ? ' (offline)' : ''}`)
    }
    return
  }
  throw Error('UNKNOWN_COMMAND')
}

try { await main() }
catch (error) {
  // Only structured codes and CLI-authored guidance are safe on shared stderr.
  const message = error instanceof Error ? error.message : ''
  const code = /^[A-Z][A-Z0-9_]{0,63}$/
  const known = code.test(message) || message.startsWith('USAGE: orbi ') ||
    /^(?:DUPLICATE_OPTION|MISSING_FLAG_VALUE): --(?:channel|kernel|platform)$/.test(message)
  const systemCode = errorCode(error)
  const fallback = systemCode && code.test(systemCode) ? systemCode : 'COMMAND_FAILED'
  console.error(`orbi: ${known ? message : fallback}`)
  process.exitCode = 1
}
