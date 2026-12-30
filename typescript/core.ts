import { binary, notice } from './notice.js'
import { endpoint as routed, serverSocket } from './server.js'
import { stage } from './progress.js'
import { installCore, manifest } from './bootstrap.js'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, statSync } from 'node:fs'
import { lstat, mkdir, readFile } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { profilePath, profileRoot } from './profile.js'
import type { PreparedLaunch } from './internal.js'
import type { BrowserInstance } from './types.js'

const win = process.platform === 'win32'
const maxFrame = 256 * 1024
type Endpoint = Omit<BrowserInstance, 'close'>
type Reply = {host?: string; latest?: string; version?: string; resources?: number; resource?: string; stage?: string; shared?: boolean;
  received?: number; total?: number; elapsed?: number; id?: number; event?: string; error?: string; protocol?: number; result?: unknown; build?: string; challenge?: string}

export function corePath() {
  const override = process.env.ORBI_CORE_PATH
  if (override !== undefined) {
    if (!path.isAbsolute(override) || !statSync(override, { throwIfNoEntry: false })?.isFile()) throw Error('INVALID_CORE_PATH')
    return override
  }
  if (Object.keys(manifest().targets).length) return null
  const project = fileURLToPath(new URL('../../core/', import.meta.url))
  if (existsSync(path.join(project, 'Cargo.toml'))) {
    for (const mode of ['debug', 'release']) {
      const file = path.join(project, 'target', mode, win ? 'orbi.exe' : 'orbi')
      if (existsSync(file)) return file
    }
  }
  const installed = binary()
  return statSync(installed, { throwIfNoEntry: false })?.isFile() ? installed : null
}

async function dial(home: string) {
  let address = path.join(home, 'core.sock')
  if (win) {
    const token = await readFile(path.join(home, 'pipe'), 'ascii')
    if (!/^[0-9a-f]{32}$/.test(token)) throw Error('INVALID_CORE_ENDPOINT')
    address = '\\\\.\\pipe\\orbi-core-' + token
  }
  const sock = createConnection(address)
  sock.on('error', () => {})
  try { await once(sock, 'connect', { signal: AbortSignal.timeout(2000) }) }
  catch (e) { sock.destroy(); throw e }
  return sock
}

let starting: Promise<void> | undefined
async function open() {
  const home = process.env.ORBI_CORE_HOME ?? path.join(os.homedir(), '.orbibrowser/runtime/v1')
  if (!path.isAbsolute(home) || home.split(path.sep).includes('..')) throw Error('INVALID_CORE_HOME')
  await mkdir(home, { recursive: true, mode: 0o700 })
  const info = await lstat(home)
  if (!info.isDirectory() || !win && (info.mode & 0o077 || info.uid !== process.geteuid?.())) {
    throw Error('INVALID_CORE_HOME')
  }
  try { return await dial(home) } catch { /* The daemon holds the exclusive startup lock. */ }
  const exe = corePath() ?? await installCore()
  starting ??= (async () => {
    const names = ['PATH', 'USER', 'HOME', 'LANG', 'TMPDIR', 'TEMP', 'TMP', 'SYSTEMROOT',
      'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR',
      'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS', 'ORBI_CORE_HOME','ORBI_CORE_PATH','ORBI_TEST_RANDOM_PORT']
    const env = Object.fromEntries(names.map(k => [k, process.env[k]]))
    const child = spawn(exe, ['managed'], { env, cwd: home, detached: true, stdio: 'ignore', windowsHide: true })
    await once(child, 'spawn')
    child.unref()
    await delay(25)
  })().finally(() => { starting = undefined })
  await starting
  // The first successful connection is the actual client, not a probe.
  for (let i = 0; i < 200; i++) {
    try { return await dial(home) } catch { await delay(25) }
  }
  throw Error('CORE_UNAVAILABLE')
}

// A socket is the instance capability. It is unreferenced only between calls.
class Link {
  private pending = Buffer.alloc(0)
  private waiting?: { resolve: (v: Reply) => void; reject: (e: Error) => void }
  private ended = false
  private terminal?: Reply
  constructor(readonly socket: Socket, readonly server?: string) {
    socket.on('close', () => {
      this.ended = true
      this.waiting?.reject(Error('CORE_DISCONNECTED'))
    })
    socket.on('timeout', () => socket.destroy())
    socket.on('data', data => {
      this.pending = Buffer.concat([this.pending, data])
      while (this.pending.length >= 4) {
        const n = this.pending.readUInt32LE()
        if (!n || n > maxFrame) { socket.destroy(); return }
        if (this.pending.length < 4 + n) return
        let reply: Reply
        try { reply = JSON.parse(this.pending.subarray(4, n+4).toString()) }
        catch { socket.destroy(); return }
        this.pending = this.pending.subarray(n+4)
        if (!reply || typeof reply !== 'object') { socket.destroy(); return }
        if (reply.event === 'progress') {
          const { resource = '', stage: action = '', shared, received = 0, total = 0, elapsed = 0 } = reply
          const label = new Map([['fonts','Fonts'], ['kernel','Kernel'], ['geoip','GeoIP']]).get(resource)
          if (label && ['checking','waiting','download','verify','extract','ready','failed'].includes(action)) {
            const detail = action !== 'download' ? '' : total
              ? ' ' + Math.floor(received * 100 / total) + '%' : ' ' + Number(received) + ' bytes'
            const prefix = shared && !['ready','failed'].includes(action) ? 'Waiting for shared ' : ''
            stage(prefix + label + ': ' + action + detail + ' (' + Number(elapsed) + 's)')
          }
          continue
        }
        if (reply.event === 'browser.exited' || reply.error) this.terminal = reply
        const waiter = this.waiting
        this.waiting = undefined
        if (reply.error) waiter?.reject(Error(reply.error))
        else waiter?.resolve(reply)
      }
    })
  }

  async send(data: object) {
    if (this.terminal?.error) throw Error(this.terminal.error)
    if (this.terminal) return this.terminal
    if (this.ended) throw Error('CORE_DISCONNECTED')
    const bytes = Buffer.from(JSON.stringify(data))
    if (bytes.length > maxFrame) throw Error('INVALID_FRAME')
    const prefix = Buffer.alloc(4)
    prefix.writeUInt32LE(bytes.length)
    this.socket.ref().setTimeout(1200000)
    try {
      return await new Promise<Reply>((resolve, reject) => {
        this.waiting = { resolve, reject }
        this.socket.write(Buffer.concat([prefix, bytes]))
      })
    } finally { this.socket.setTimeout(0) }
  }

  async call<T>(method: string, params: object, prepared?: PreparedLaunch) {
    const hello = await this.send({ id: 0, method: 'core.hello', protocol: 1, minimum:'0.3.0', token: this.server ? process.env.ORBI_SERVER_TOKEN : undefined, exact:process.env.ORBI_CORE_VERSION })
    if (hello.protocol !== 1 || hello.resources !== 1) throw Error('INCOMPATIBLE_CORE')
    if (!this.server && method === 'browser.launch' && hello.latest && hello.version) notice(hello.version, hello.latest)
    let msg = await this.send({ id: 1, method, params })
    if (msg.event === 'grant' && msg.challenge && msg.build && prepared?.authorize) {
      const grant = await prepared.authorize(msg.challenge, msg.build, prepared.request, this.server ? hello.host : undefined)
      msg = await this.send({ grant })
    }
    if (msg.id !== 1 || !msg.result) throw Error('INVALID_FRAME')
    if (this.server && (method === 'browser.launch' || method === 'browser.connect')) {
      return routed(this.server, msg.result as Endpoint) as T
    }
    return msg.result as T
  }
}

export async function coreCall<T>(method: string, params: object, server?: string) {
  const link = new Link(server ? await serverSocket(server) : await open(), server)
  try { return await link.call<T>(method, params) }
  finally { link.socket.destroy() }
}

function instance(endpoint: Endpoint, params: object, owner?: Link, server?: string): BrowserInstance {
  let closing: Promise<void> | undefined
  async function close() {
    if (!owner) {
      await coreCall('browser.close', { ...params, pid: endpoint.pid, wsEndpoint: endpoint.wsEndpoint }, server)
      return
    }
    try {
      const msg = await owner.send({ id: 2, method: 'browser.close' })
      if (msg.id !== 2 && msg.event !== 'browser.exited') throw Error('INVALID_FRAME')
    } finally { owner.socket.destroy() }
  }
  return { ...endpoint, close: () => closing ??= close().catch(e => { closing = undefined; throw e }) }
}

export async function coreConnect(profile: string, server?: string) {
  if (server !== undefined) {
    if (!server) throw Error('INVALID_CORE_URL')
    return instance(await coreCall<Endpoint>('browser.connect', {profile}, server), {profile}, undefined, server)
  }
  await profilePath(profile, false)
  const params = { root: profileRoot(), profile }
  return instance(await coreCall<Endpoint>('browser.connect', params), params)
}

export async function coreLaunch(executable: string, prepared: PreparedLaunch, server?: string) {
  const { request, headless, args, startupUrls, profile } = prepared
  const name = profile ? { root: server ? undefined : profileRoot(), profile } : {}
  const link = new Link(server ? await serverSocket(server) : await open(), server)
  try {
    const result = await link.call<Endpoint>('browser.launch',
      { ...name, request, headless, args, startupUrls, executable: server ? undefined : executable, authorized: !!prepared.authorize }, prepared)
    if (request.detached) { link.socket.destroy(); return instance(result, name, undefined, server) }
    link.socket.unref()
    return instance(result, name, link)
  } catch (e) { link.socket.destroy(); throw e }
}
