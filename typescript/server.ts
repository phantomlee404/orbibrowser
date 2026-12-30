import { readFileSync } from 'node:fs'
import { once } from 'node:events'
import { createConnection, isIP } from 'node:net'
import { connect as secure } from 'node:tls'
import type { BrowserInstance } from './types.js'

export function address(url: string) {
  const m = /^(tcp|tls):\/\/([a-zA-Z0-9.-]+):([1-9]\d{0,4})$/.exec(url)
  if (!m || +m[3] > 65535) throw TypeError('INVALID_CORE_URL')
  if (m[1] === 'tcp' && m[2] !== '127.0.0.1') throw TypeError('TLS_REQUIRED')
  return { tls: m[1] === 'tls', host: m[2], port: +m[3] }
}

export async function serverSocket(url: string) {
  const {tls, host, port} = address(url)
  const sock = tls ? secure({host, port, rejectUnauthorized: true, ca: process.env.ORBI_SERVER_CA ? readFileSync(process.env.ORBI_SERVER_CA) : undefined, servername: isIP(host) ? undefined : host})
    : createConnection({host, port})
  sock.on('error', () => {})
  try {
    await once(sock, tls ? 'secureConnect' : 'connect', {signal: AbortSignal.timeout(8000)})
    sock.write('ORBI')
    return sock
  } catch (e) { sock.destroy(); throw e }
}

export function endpoint(url: string, instance: Omit<BrowserInstance, 'close'>) {
  const {tls, host, port} = address(url)
  const query = new URL(instance.wsEndpoint).search
  if (!/^\?port=[1-9]\d{0,4}&id=[a-f0-9]{32}$/.test(query)) throw Error('INVALID_ROUTE')
  const suffix = (tls ? 's' : '') + '://' + host + ':' + port + '/' + query
  return { ...instance, wsEndpoint: 'ws' + suffix, cdpUrl: 'http' + suffix.split('/?')[0] + new URL(instance.cdpUrl).pathname }
}
