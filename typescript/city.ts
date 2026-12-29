import os from 'node:os'
import path from 'node:path'

export interface CityRecord {
  country?: { iso_code?: string }
  location?: { time_zone?: string; latitude?: number; longitude?: number; accuracy_radius?: number }
}

function windowsRoot(key: 'SystemRoot' | 'LOCALAPPDATA') {
  const dir = process.env[key]
  if (!dir) throw Error('MISSING_WINDOWS_DIRECTORY')
  return dir
}

const win = process.platform === 'win32'
export const curl = win ? path.join(windowsRoot('SystemRoot'), 'System32', 'curl.exe') : '/usr/bin/curl'

export function geoRoot() {
  const root = process.env.ORBI_CACHE_ROOT ?? (win
    ? path.join(windowsRoot('LOCALAPPDATA'), 'OrbiBrowser', 'Cache')
    : path.join(os.homedir(), 'Library', 'Caches', 'OrbiBrowser'))
  if (!path.isAbsolute(root) || root.split(/[\\/]/).includes('..')) throw Error('INVALID_CACHE_DIRECTORY')
  return root
}
