#!/usr/bin/env node
import { host } from '../js/host.mjs'
import { installRelease, listKernels, selectRelease } from '../js/kernel.mjs'
import { environmentInfo, upgradeEnvironment } from '../js/upgrade.mjs'
import { syncFonts } from '../js/fonts.mjs'
import { TARGET_PLATFORMS } from '../js/environment.mjs'

const help = `Usage:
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

function parseArgs(argv) {
  if (argv.some(arg => arg.startsWith('--') && arg.includes('='))) throw Error('UNKNOWN_OPTION')
  const [command, ...rest] = argv
  const positional = []
  const flags = Object.create(null)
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

async function main() {
  const { command, positional, flags } = parseArgs(process.argv.slice(2))
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(help)
    return
  }
  const allowed = command === 'install' ? ['channel']
    : command === 'upgrade' ? (positional.length ? ['kernel', 'channel'] : ['channel'])
      : command === 'fonts' ? ['platform'] : []
  if (Object.keys(flags).some(key => !allowed.includes(key))) throw Error('UNKNOWN_OPTION')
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
    const platforms = flags.platform ? [flags.platform] : TARGET_PLATFORMS
    if (platforms.some(p => !TARGET_PLATFORMS.includes(p))) throw Error('INVALID_TARGET_PLATFORM')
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
  const message = typeof error?.message === 'string' ? error.message : ''
  const code = /^[A-Z][A-Z0-9_]{0,63}$/
  const known = code.test(message) || message.startsWith('USAGE: orbi ') ||
    /^(?:DUPLICATE_OPTION|MISSING_FLAG_VALUE): --(?:channel|kernel|platform)$/.test(message)
  const fallback = code.test(error?.code) ? error.code : 'COMMAND_FAILED'
  console.error(`orbi: ${known ? message : fallback}`)
  process.exitCode = 1
}
