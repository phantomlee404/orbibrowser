import { randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import type { LaunchRequest } from './internal.js'
import type { Authorize } from './license.js'

type ChannelRequest = LaunchRequest & { transport: 'cdp'; grant?: Awaited<ReturnType<Authorize>> }
type Acknowledgement = { browserPid: number; error?: never } | { browserPid?: never; error: string }
type StartBrowser = (env: NodeJS.ProcessEnv, handle: string) => Promise<void>

function canonical(_key: string, value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const fields = value as Record<string, unknown>
  return Object.fromEntries(Object.keys(fields).sort().map(k => [k, fields[k]]))
}

async function exchange(
  socket: Socket, secret: Buffer, request: ChannelRequest, authorize: Authorize | null
): Promise<Acknowledgement> {
  socket.setTimeout(10000, () => socket.destroy())
  let pending = Buffer.alloc(0)
  let browserPid: number | undefined
  const requestId = randomBytes(16).toString('hex')
  for await (const bytes of socket) {
    pending = Buffer.concat([pending, bytes])
    if (!browserPid) {
      if (pending.length < (authorize ? 101 : 36)) continue
      if (!timingSafeEqual(pending.subarray(0, 32), secret)) break
      const length = authorize ? 101 + pending[100] : 36
      if (length > 165 || pending.length > length) break
      if (pending.length < length) continue
      browserPid = pending.readUInt32LE(32)
      if (!browserPid) break
      if (authorize) {
        try {
          const grant = await authorize(pending.toString('utf8', 36, 100), pending.toString('utf8', 101), request)
          request = { ...request, grant }
        } catch (error) {
          const known = ['INVALID_LICENSE', 'SUBSCRIPTION_INACTIVE', 'ACCOUNT_SUSPENDED', 'CONCURRENCY_LIMIT', 'INVALID_SCOPE', 'INVALID_GRANT']
          return { error: error instanceof Error && known.includes(error.message) ? error.message : 'LICENSE_UNAVAILABLE' }
        }
      }
      pending = Buffer.alloc(0)
      const body = Buffer.from(JSON.stringify({
        ...request, version: 2, op: 'launch', mode: request.profileId ? 'persistent' : 'ephemeral', requestId, browserPid
      }, canonical).replaceAll('<', '\\u003C'))
      if (body.length > 65536) break
      const size = Buffer.alloc(4)
      size.writeUInt32LE(body.length)
      socket.write(Buffer.concat([size, body]))
      continue
    }
    if (pending.length < 4) continue
    const size = pending.readUInt32LE()
    if (!size || size > 65536 || pending.length > size + 4) break
    if (pending.length < size + 4) continue
    const reply: Record<string, unknown> = JSON.parse(pending.toString('utf8', 4))
    if (reply.version !== 2 || reply.browserPid !== browserPid) break
    if (reply.status === 'error' && typeof reply.code === 'string' && /^[A-Z_]{1,64}$/.test(reply.code)) {
      return { error: reply.code }
    }
    if (reply.status === 'published' && reply.requestId === requestId) return { browserPid }
    break
  }
  return { error: 'LAUNCH_CHANNEL_FAILED' }
}

// Configuration and CDP use separate channels. Close the listener after one
// connection, even when the peer fails to present the launch secret.
export async function directLaunch(request: ChannelRequest, start: StartBrowser, authorize: Authorize | null) {
  const id = randomBytes(16).toString('hex')
  const secret = randomBytes(16).toString('hex')
  const win = process.platform === 'win32'
  const endpoint = (win ? '\\\\.\\pipe\\' : '/tmp/') + 'orbi-' + id
  let peer: Socket | undefined
  let result: Promise<Acknowledgement> | undefined
  const connected = Promise.withResolvers<void>()
  const server = createServer(socket => {
    if (peer) {
      socket.destroy()
      return
    }
    peer = socket
    server.close()
    result = exchange(socket, Buffer.from(secret), request, authorize)
      .catch(() => ({ error: 'LAUNCH_CHANNEL_FAILED' }))
      .finally(() => socket.destroy())
    connected.resolve()
  })
  try {
    server.listen(endpoint)
    await once(server, 'listening')
    if (!win) chmodSync(endpoint, 0o600)
    const env: NodeJS.ProcessEnv = { ...process.env, IS_ORBIBROWSER_PARENT_PROCESS_TO_START: 'true',
      ORBI_SDK_CHANNEL: id + secret + process.pid }
    for (const name of Object.keys(env)) if (name.toUpperCase() === 'ORBI_LICENSE_KEY') delete env[name]
    await start(env, authorize ? '--orbi-launch-handle=sdk-auth' : '--orbi-launch-handle=sdk')
    // A raw spawn returns before the browser has had a chance to connect.
    if (!peer) {
      const timer = setTimeout(connected.resolve, 10000)
      try { await connected.promise } finally { clearTimeout(timer) }
    }
    const ack = await result
    if (!ack?.browserPid) throw Error('LAUNCH_CHANNEL_FAILED')
    return ack.browserPid
  } catch (cause) {
    if (peer && !peer.destroyed) peer.destroy()
    const ack = await result
    throw Error(ack?.error ?? 'BROWSER_LAUNCH_FAILED', { cause })
  } finally {
    if (server.listening) server.close()
    peer?.destroy()
  }
}
