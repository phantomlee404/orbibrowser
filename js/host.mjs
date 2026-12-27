// Resolve the native SDK process, not the profile's emulated platform.
export const bundleLabels = Object.freeze({
  'darwin-arm64': 'mac-arm64',
  'darwin-x64': 'mac-x64',
  'win32-x64': 'win-x64',
  'linux-x64': 'linux-x64',
  'linux-arm64': 'linux-arm64'
})

export function hostTag(platform, arch) {
  const tag = `${platform}-${arch}`
  return Object.hasOwn(bundleLabels, tag) ? tag : null
}

export const host = hostTag(process.platform, process.arch)
