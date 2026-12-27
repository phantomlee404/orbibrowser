// A detached Node child only watches one newly created temporary profile.
// It never launches, signals, or receives configuration for the browser.
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { errorCode } from './errors.js'

async function identity(dir: string) {
  const stat = await fs.lstat(dir, { bigint: true })
  const marker = await fs.lstat(path.join(dir, '.orbi-ephemeral'), { bigint: true })
  if (!stat.isDirectory() || !marker.isFile() || marker.size !== 0n ||
      !stat.ino || !marker.ino || marker.nlink !== 1n) throw Error()
  return `${stat.dev}:${stat.ino}:${marker.dev}:${marker.ino}`
}

async function watch(message: unknown) {
  if (!message || typeof message !== 'object' || !('dir' in message) || !('pid' in message) ||
      !process.send) throw Error()
  const { dir, pid } = message
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 1 ||
      typeof dir !== 'string' || !path.isAbsolute(dir) ||
      !/^orbi-cdp-js-[a-zA-Z0-9]{6}$/.test(path.basename(dir)) ||
      await fs.realpath(path.dirname(dir)) !== await fs.realpath(os.tmpdir())) throw Error()
  const original = await identity(dir)
  const disconnected = new Promise<void>(resolve => process.once('disconnect', resolve))
  process.send('armed')
  await disconnected
  for (let i = 0; i < 150; ++i) {
    await delay(100)
    try {
      process.kill(pid, 0)
    } catch (error) {
      if (errorCode(error) !== 'ESRCH') return
      // Give normal framework teardown priority. Recheck both identities
      // after moving the directory out of the framework's namespace.
      if (!path.basename(dir).startsWith('orbi-cdp-js-')) await delay(500)
      if (await identity(dir) !== original) return
      const tomb = path.join(path.dirname(dir), 'orbi-clean-' + randomUUID())
      await fs.rename(dir, tomb)
      if (await identity(tomb) === original) {
        await fs.rm(tomb, { recursive: true, maxRetries: 6, retryDelay: 120 })
        process.exitCode = 0
      }
      return
    }
  }
}

process.once('message', message => {
  process.exitCode = 1
  watch(message).catch(() => {
    // Missing, replaced or already cleaned up: never search for another path.
    if (process.connected) process.disconnect()
  })
})
