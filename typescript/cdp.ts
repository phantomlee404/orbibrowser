import { type ChildProcess, fork, spawn } from 'node:child_process'
import { once } from 'node:events'
import { lstat, mkdtemp, readFile, rmdir } from 'node:fs/promises'
import { get } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { directLaunch } from './channel.js'
import { errorCode } from './errors.js'
import type { PreparedLaunch } from './internal.js'
import { profilePath } from './profile.js'
import type { BrowserInstance } from './types.js'

type Session = Omit<BrowserInstance, 'close'>
type Endpoint = Omit<Session, 'pid'>

interface CDPResults {
  'SystemInfo.getProcessInfo': { processInfo: { type: string; id: number }[] }
  'Target.getTargets': { targetInfos: { type: string; url: string; targetId: string }[] }
  'Target.createTarget': { targetId: string }
  'Target.closeTarget': { success: boolean }
  'Browser.close': unknown
}

type Send = <M extends keyof CDPResults>(method: M, params?: Record<string, string>) => Promise<CDPResults[M]>

// Avoid system proxies and redirects. The port file can appear before the
// HTTP server accepts requests, or while Chromium is still writing it.
function version(port: number) {
  return new Promise<unknown>((resolve, reject) => {
    const request = get({
      host: '127.0.0.1', port, path: '/json/version', agent: false, signal: AbortSignal.timeout(1000)
    }, response => {
      let body = ''
      response.on('error', reject)
      response.on('data', data => {
        body += data
        if (body.length > 65536) response.destroy(Error('INVALID_CDP_RESPONSE'))
      })
      response.on('end', () => {
        try { resolve(response.statusCode === 200 && JSON.parse(body).webSocketDebuggerUrl) }
        catch (error) { reject(error) }
      })
    })
    request.on('error', reject)
  })
}

async function readEndpoint(dir: string): Promise<Endpoint | null> {
  const file = path.join(dir, 'DevToolsActivePort')
  const stat = await lstat(file)
  if (!stat.isFile() || stat.size > 128) throw Error('INVALID_CDP_SESSION')
  const match = /^([1-9]\d{0,4})\r?\n(\/devtools\/browser\/[a-f0-9-]{36})\s*$/.exec(await readFile(file, 'utf8'))
  if (!match || +match[1] > 65535) return null
  const port = +match[1]
  const address = `127.0.0.1:${port}`
  return { port, cdpUrl: `http://${address}`, wsEndpoint: `ws://${address}${match[2]}` }
}

async function ready(dir: string, child: ChildProcess) {
  const deadline = performance.now() + 30000
  while (performance.now() < deadline) {
    if (child.exitCode !== null || child.signalCode) throw Error('BROWSER_DISCONNECTED')
    let endpoint
    try {
      endpoint = await readEndpoint(dir)
    } catch (error) {
      if (!['ENOENT', 'EBUSY', 'EPERM'].includes(errorCode(error) ?? '')) throw error
    }
    if (endpoint) {
      const live = await version(endpoint.port).catch(() => null)
      if (live === endpoint.wsEndpoint) return endpoint
      if (live) throw Error('CDP_ENDPOINT_MISMATCH')
    }
    await delay(40)
  }
  throw Error('CDP_TIMEOUT')
}

async function openTabs(send: Send, urls: readonly string[]) {
  const { targetInfos } = await send('Target.getTargets')
  const blank = targetInfos.filter(t => t.type === 'page' && t.url === 'about:blank')
  for (const url of urls) {
    const result = await send('Target.createTarget', { url })
    if (!result.targetId) throw Error('STARTUP_NAVIGATION_FAILED')
  }
  if (blank.length === 1) {
    await send('Target.closeTarget', { targetId: blank[0].targetId })
  }
}

// Verify the browser PID on the same connection that performs the operation.
async function control(session: Session, close = false, urls: readonly string[] = []) {
  const ws = new WebSocket(session.wsEndpoint)
  const signal = AbortSignal.timeout(5000)
  try {
    await once(ws, 'open', { signal })
    let number = 0
    const send: Send = async <M extends keyof CDPResults>(method: M, params?: Record<string, string>) => {
      const id = ++number
      const reply = once(ws, 'message', { signal })
      ws.send(JSON.stringify({ id, method, params }))
      const data: { id: number; result?: CDPResults[M] } = JSON.parse((await reply)[0].data)
      if (data.id !== id || !data.result) throw Error('INVALID_CDP_RESPONSE')
      return data.result
    }
    const { processInfo } = await send('SystemInfo.getProcessInfo')
    if (!processInfo.some(p => p.type === 'browser' && p.id === session.pid)) throw Error('PROCESS_MISMATCH')
    if (urls.length) await openTabs(send, urls)
    if (close) {
      const ended = once(ws, 'close', { signal }).catch(() => null)
      await send('Browser.close')
      if (!await ended) throw Error('CDP_CLOSE_TIMEOUT')
    }
  } finally { ws.close() }
}

function detachedInstance(session: Session, child?: ChildProcess): BrowserInstance {
  let closing: Promise<void> | null = null
  async function stop() {
    if (child && (child.exitCode !== null || child.signalCode)) return
    await control(session, true)
    if (child && child.exitCode === null && !child.signalCode) {
      child.ref()
      try { await once(child, 'exit', { signal: AbortSignal.timeout(10000) }) }
      finally { child.unref() }
    }
  }
  return { ...session, close: () => closing ??= stop().catch(error => { closing = null; throw error }) }
}

// Chromium publishes the session before DevToolsActivePort, even when the
// starting host exits. Never create or repair this record from the SDK.
async function verifySession(dir: string, endpoint: Endpoint, expectedPid?: number) {
  const file = path.join(dir, '.orbi-session')
  let record: Record<string, unknown> | undefined
  try {
    const stat = await lstat(file)
    if (stat.isFile() && stat.size <= 1024) record = JSON.parse(await readFile(file, 'utf8'))
  } catch (error) { throw Error('INVALID_CDP_SESSION', { cause: error }) }
  if (record?.profileId !== path.basename(dir) || typeof record.pid !== 'number' ||
      !Number.isSafeInteger(record.pid) || record.pid <= 1) {
    throw Error('INVALID_CDP_SESSION')
  }
  if (expectedPid !== undefined && record.pid !== expectedPid) throw Error('PROCESS_MISMATCH')
  if (record.port !== endpoint.port || record.cdpUrl !== endpoint.cdpUrl ||
      record.wsEndpoint !== endpoint.wsEndpoint) throw Error('CDP_ENDPOINT_MISMATCH')
  return record.pid
}

/** Reconnect to a running detached browser by profile name without launching a new one. */
export async function connect(profile: string): Promise<BrowserInstance> {
  const dir = await profilePath(profile, false)
  const endpoint = await readEndpoint(dir)
  if (!endpoint) throw Error('CDP_ENDPOINT_MISMATCH')
  const pid = await verifySession(dir, endpoint)
  if (await version(endpoint.port).catch(() => null) !== endpoint.wsEndpoint) throw Error('CDP_ENDPOINT_MISMATCH')
  const session = { pid, ...endpoint }
  await control(session)
  return detachedInstance(session)
}

async function watchDirectory(dir: string, pid: number, owner: ChildProcess) {
  const temp = os.tmpdir()
  const child = fork(new URL('./cleanup.js', import.meta.url), [], {
    detached: true, windowsHide: true, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: { TEMP: temp, TMP: temp, TMPDIR: temp, SystemRoot: process.env.SystemRoot }
  })
  const disconnect = () => { if (child.connected) child.disconnect() }
  owner.once('exit', disconnect)
  if (owner.exitCode != null || owner.signalCode != null) disconnect()
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = () => { clearTimeout(timer); reject(Error('CLEANUP_UNAVAILABLE')) }
      const timer = setTimeout(fail, 5000)
      child.once('error', fail)
      child.once('exit', fail)
      child.once('message', msg => {
        clearTimeout(timer)
        if (msg !== 'armed') return fail()
        child.off('exit', fail)
        resolve()
      })
      child.send({ pid, dir })
    })
    child.unref()
    child.channel?.unref()
    return child
  } catch (error) {
    disconnect()
    throw error
  }
}

export async function startCDP(executable: string, prepared: PreparedLaunch): Promise<BrowserInstance> {
  const { headless, request, directory, args, startupUrls, authorize } = prepared
  const dir = directory ?? await mkdtemp(path.join(os.tmpdir(), 'orbi-cdp-js-'))
  let child: ChildProcess | undefined
  let watcher: ChildProcess | undefined
  let closing: Promise<void> | undefined
  const stop = async () => {
    if (child?.pid && child.exitCode === null && !child.signalCode) {
      const exited = once(child, 'exit')
      if (request.detached) child.kill('SIGKILL')
      else child.stdio[3]?.destroy()
      const timer = setTimeout(() => child?.kill('SIGKILL'), 10000)
      try { await exited } finally { clearTimeout(timer) }
    }
    if (watcher) {
      watcher.ref()
      if (watcher.exitCode === null && !watcher.signalCode) await once(watcher, 'exit')
      if (watcher.exitCode !== 0) throw Error('CLEANUP_FAILED')
    } else if (!directory) {
      // Failed before publication: only remove an empty directory.
      await rmdir(dir).catch(() => {})
    }
  }
  const close = () => closing ??= stop()
  try {
    const pid = await directLaunch({ ...request, transport: 'cdp' }, async (env, handle) => {
      child = spawn(executable, [
        handle, '--remote-debugging-pipe', `--user-data-dir=${dir}`,
        '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
        '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows', '--disable-default-apps', '--disable-sync',
        '--metrics-recording-only', '--disable-stack-profiler', '--disable-features=CalculateNativeWinOcclusion',
        ...(process.platform === 'win32' ? ['--do-not-de-elevate'] : []),
        ...(headless ? ['--headless'] : []), ...args, 'about:blank'
      ], request.detached ? { env, detached: true, stdio: 'ignore', windowsHide: true }
        : { env, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
      await once(child, 'spawn')
      child.stdio[3]?.on('error', () => {})
      const output = child.stdio[4]
      if (output && 'resume' in output) output.on('error', () => {}).resume()
    }, authorize)
    if (!child || pid !== child.pid || child.exitCode !== null || child.signalCode) throw Error('PROCESS_MISMATCH')
    if (!directory) watcher = await watchDirectory(dir, pid, child)
    const endpoints = await ready(dir, child)
    if (child.exitCode !== null || child.signalCode) throw Error('BROWSER_DISCONNECTED')
    const session = { pid, ...endpoints }
    if (request.detached) await verifySession(dir, endpoints, pid)
    if (request.detached || startupUrls.length) await control(session, false, startupUrls)
    if (request.detached) {
      child.unref()
      return detachedInstance(session, child)
    }
    return { ...endpoints, pid, close }
  } catch (error) {
    await close()
    throw error
  }
}
