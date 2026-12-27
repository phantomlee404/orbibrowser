import { createHash } from 'node:crypto'
import { lstat, mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { PreparedLaunch } from './internal.js'

export function profileRoot() {
  const base = process.platform === 'win32' ? process.env.LOCALAPPDATA :
    path.join(os.homedir(), process.platform === 'darwin' ? 'Library/Application Support' : '.local/share')
  const root = process.env.ORBI_PROFILE_ROOT ?? path.join(base ?? '', 'OrbiBrowser', 'Profiles')
  if (!path.isAbsolute(root) || root.split(path.sep).includes('..')) throw TypeError('INVALID_PROFILE_ROOT')
  return root
}

// Names are opaque, case-sensitive UTF-8 strings, never filesystem paths.
export async function profilePath(name: string, create = true) {
  if (typeof name !== 'string' || !name.isWellFormed()) throw TypeError('INVALID_PROFILE_NAME')
  name = name.normalize('NFC')
  if (!name || name !== name.trim() || ['.', '..'].includes(name) ||
      /[\/\\\x00-\x1f\x7f]/.test(name) || Buffer.byteLength(name) > 128) throw TypeError('INVALID_PROFILE_NAME')
  const root = profileRoot()
  const dir = path.join(root, createHash('sha256').update(name).digest('hex'))
  for (const folder of [root, dir]) {
    if (create) await mkdir(folder, { recursive: true, mode: 0o700 })
    const info = await lstat(folder)
    if (!info.isDirectory() || (process.platform !== 'win32' &&
        (info.uid !== process.geteuid?.() || (info.mode & 0o077)))) throw Error('INVALID_PROFILE_DIRECTORY')
  }
  return dir
}

export async function persistent(prepared: PreparedLaunch, name: string) {
  prepared.directory = await profilePath(name)
  prepared.profile = name.normalize('NFC')
  prepared.request.profileId = path.basename(prepared.directory)
  return prepared
}
