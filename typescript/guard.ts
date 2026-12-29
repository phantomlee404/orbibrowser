import { constants, writeSync } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { tryLock } from 'fs-native-extensions'
import { errorCode } from './errors.js'
import { stage } from './progress.js'

// Some filesystems do not expose intermediate sizes while curl writes.
export const kernelDownloadSeconds = 3600

// Lock byte 0 (whole-file advisory flock on macOS). Byte 1 stores 1 + percent
// (0 = idle). Closing the descriptor, including on process death, releases it.
export async function cacheGuard(file: string, label: string,
  { shared = false, background = false, kernel = false } = {}) {
  const invalid = kernel ? 'INVALID_KERNEL_CACHE' : 'INVALID_FONT_ROOT'
  const previous = await lstat(file).catch(error => {
    if (errorCode(error) !== 'ENOENT') throw error
  })
  if (previous && !previous.isFile()) throw Error(invalid)
  const handle = await open(file, constants.O_RDWR | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.nlink !== 1) throw Error(invalid)
    const timeout = kernel ? (kernelDownloadSeconds + 330) * 1000 : 630000
    let deadline = performance.now() + timeout
    let last = 0
    const status = Buffer.alloc(1)
    for (;;) {
      try {
        if (tryLock(handle.fd, 0, process.platform === 'darwin' ? 0 : 1, { shared })) break
      } catch (error) {
        // libuv maps Windows lock contention to EBUSY.
        if (process.platform !== 'win32' || errorCode(error) !== 'EBUSY') throw error
      }
      if (background) {
        await handle.close()
        return null
      }
      const { bytesRead } = await handle.read(status, 0, 1, 1)
      const value = status[0]
      if (bytesRead && value >= 1 && value <= 101 && value !== last) {
        if (!last || Math.floor((value - 1) / 10) !== Math.floor((last - 1) / 10)) {
          stage(`Shared download: ${label} ${value - 1}%`)
        }
        last = value
        deadline = performance.now() + timeout
      }
      if (performance.now() >= deadline) throw Error(kernel ? 'KERNEL_INSTALL_TIMEOUT' : 'FONT_SYNC_TIMEOUT')
      await delay(100)
    }
    const publish = (value: number) => {
      status[0] = value
      try { writeSync(handle.fd, status, 0, 1, 1) } catch { /* Progress is advisory. */ }
    }
    if (!shared) publish(0)
    return {
      publish,
      async release() {
        if (!shared) publish(0)
        await handle.close()
      }
    }
  } catch (error) {
    await handle.close()
    throw error
  }
}
