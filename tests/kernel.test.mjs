import assert from 'node:assert/strict'
import childProcess, { execFile } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { PassThrough } from 'node:stream'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { installKernel } from 'orbibrowser'
import { host, bundleLabels } from '../dist/typescript/host.js'

const digest = buffer => createHash('sha256').update(buffer).digest('hex')
const python = (code, ...args) => promisify(execFile)(process.env.PYTHON ?? 'python3', ['-B', '-c', code, ...args],
  { cwd: fileURLToPath(new URL('../python/', import.meta.url)) })

test('download privacy: private query stays off argv and unpack errors omit paths', { skip: !host }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orbi-private-'))
  const archive = Buffer.from('fixture')
  const url = 'https://example.invalid/app.zip?label=private-value&note="text"&part=%2B'
  const manifest = path.join(root, 'releases.json')
  const release = { host, channel: 'stable', version: '159.0.1.1.1', url,
    executable: 'app', bytes: archive.length, sha256: digest(archive), executableSha256: digest(archive) }
  const publish = url => writeFile(manifest, JSON.stringify({ version: 1, releases: [{ ...release, url }] }))
  const old = { ...process.env }
  let argv, input = ''
  const stub = t.mock.method(childProcess, 'execFile', (file, args, options, done) => {
    if (!args.includes('--output')) {
      done(Error('unpack failed in ' + root))
      return
    }
    argv = args
    assert.equal(options.timeout, 3605000)
    const stdin = new PassThrough()
    stdin.on('data', chunk => { input += chunk })
    writeFile(args[args.indexOf('--output') + 1], archive).then(() => done(null, '200'), done)
    return { stdin }
  })
  syncBuiltinESMExports()
  try {
    process.env.ORBI_CACHE_ROOT = root
    process.env.ORBI_RELEASE_MANIFEST = manifest
    const sdk = await import('../dist/typescript/kernel.js?privacy')
    await publish(url + '\n')
    await assert.rejects(sdk.installKernel(), /INVALID_KERNEL_URL/)
    assert.equal(stub.mock.callCount(), 0)
    await publish(url)
    await assert.rejects(sdk.installKernel(), e => e.message === 'KERNEL_UNPACK_FAILED')
    assert.ok(!argv.join(' ').includes('private-value'))
    assert.equal(argv[argv.indexOf('--config') + 1], '-')
    assert.equal(argv[argv.indexOf('--speed-limit') + 1], '1')
    assert.equal(argv[argv.indexOf('--speed-time') + 1], '120')
    assert.equal(argv[argv.indexOf('--max-time') + 1], '3600')
    assert.equal(input, 'url = ' + JSON.stringify(url) + '\n')
  } finally {
    stub.mock.restore()
    syncBuiltinESMExports()
    for (const key of ['ORBI_CACHE_ROOT', 'ORBI_RELEASE_MANIFEST']) {
      if (old[key] === undefined) delete process.env[key]
      else process.env[key] = old[key]
    }
    await rm(root, { recursive: true, force: true })
  }
})

test('install pinned releases across SDKs; reject corrupt archives, cache and wrong channel',
  { skip: !host }, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'orbi-install-'))
    const old = { ...process.env }
    t.after(async () => {
      for (const key of ['ORBI_CACHE_ROOT', 'ORBI_RELEASE_MANIFEST']) {
        if (old[key] === undefined) delete process.env[key]
        else process.env[key] = old[key]
      }
      await rm(root, { recursive: true, force: true, maxRetries: 6 })
    })
    const manifest = path.join(root, 'releases.json')
    process.env.ORBI_CACHE_ROOT = root
    process.env.ORBI_RELEASE_MANIFEST = manifest
    const version = '152.0.7977.82.10'
    const mac = path.join(root, `OrbiBrowser-mac-arm64-${version}-202612211200.zip`)
    const win = path.join(root, `OrbiBrowser-win-x64-${version}-202612211200.zip`)
    const app = 'OrbiBrowser.app/Contents/MacOS/OrbiBrowser'
    const intel = path.join(root, `OrbiBrowser-mac-x64-${version}-202612211200.zip`)
    const linux = path.join(root, `OrbiBrowser-linux-x64-${version}-202612211200.zip`)
    const arm = path.join(root, `OrbiBrowser-linux-arm64-${version}-202612211200.zip`)
    const exe = 'orbibrowser.exe'
    await python(`
import sys, zipfile
for archive, name in zip(sys.argv[1:6], sys.argv[6:]):
    with zipfile.ZipFile(archive, 'w') as bundle:
        entry = zipfile.ZipInfo(name)
        entry.create_system = 3
        entry.external_attr = 0o100755 << 16
        bundle.writestr(entry, name.encode())
`, mac, win, intel, linux, arm, app, exe, app, 'orbibrowser', 'orbibrowser')
    const generate = async (...extra) => JSON.parse((await promisify(execFile)(process.env.PYTHON ?? 'python3', [
      '-B', fileURLToPath(new URL('../tools/release_manifest.py', import.meta.url)),
      '--manifest', manifest, '--channel', 'preview',
      '--mac', mac, '--mac-executable', app, '--win', win, '--win-executable', exe,
      '--mac-x64', intel, '--linux-x64', linux, '--linux-arm64', arm, ...extra
    ])).stdout)
    await writeFile(manifest, JSON.stringify({ version: 1, releases: [] }))
    const generated = await generate()
    assert.equal(generated.releases.length, 5)
    for (const entry of generated.releases) {
      assert.equal(entry.url, `https://download.orbibrowser.com/kernels/${version}/OrbiBrowser-${bundleLabels[entry.host]}.zip`)
    }
    const previous = generated.releases.map(r => ({
      ...r, version: '152.0.7977.82.9', url: r.url.replace(version, '152.0.7977.82.9')
    }))
    await writeFile(manifest, JSON.stringify({ version: 1, releases: previous }))
    const combined = await generate()
    assert.deepEqual(combined.releases, [...generated.releases, ...previous])
    await writeFile(manifest, JSON.stringify(combined))
    assert.deepEqual(await generate(), combined)
    await assert.rejects(generate('--base-url', 'https://other.example.org'), /conflicting release/)
    await assert.rejects(generate('--base-url', 'http://example.org'), /HTTPS/)
    await assert.rejects(generate('--mac-executable', 'missing'), /missing executable/)
    const mismatch = win.replace('.82.10-', '.82.11-')
    await copyFile(win, mismatch)
    await assert.rejects(generate('--win', mismatch), /versions differ/)
    const zip = {
      'win32-x64': win, 'darwin-arm64': mac, 'darwin-x64': intel, 'linux-arm64': arm, 'linux-x64': linux
    }[host]
    const archive = await readFile(zip)
    let calls = 0
    let slow = false
    const server = createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: '/fixture.zip' }).end()
        return
      }
      calls++
      if (slow) setTimeout(() => res.end(archive), 600)
      else res.end(archive)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => server.close())
    const item = generated.releases.find(r => r.host === host)
    assert.equal(item.sha256, digest(archive))
    assert.equal(item.executableSha256, digest(item.executable))
    item.url = `http://127.0.0.1:${server.address().port}/fixture.zip`
    const publish = fields => writeFile(manifest, JSON.stringify({ version: 1, releases: [{ ...item, ...fields }] }))
    const select = { releaseChannel: 'preview', browserVersion: item.version }
    const py = () => python('from orbibrowser import install_kernel; print(install_kernel(release_channel="preview"))')
    await publish({ url: item.url.replace('/fixture.zip', '/redirect') })
    await assert.rejects(installKernel(select), /KERNEL_DOWNLOAD_FAILED/)
    await assert.rejects(py(), /KERNEL_DOWNLOAD_FAILED/)
    assert.equal(calls, 0)
    await publish({ sha256: '0'.repeat(64) })
    await assert.rejects(installKernel(select), /INVALID_KERNEL_ARCHIVE/)
    await assert.rejects(py(), /INVALID_KERNEL_ARCHIVE/)
    assert.deepEqual(await readdir(path.join(root, 'kernels')), [])
    await publish({})
    await assert.rejects(installKernel(), /KERNEL_NOT_PUBLISHED/)
    const first = await installKernel(select)
    assert.equal((await py()).stdout.trim(), first)
    assert.equal(calls, 3)
    await writeFile(first, 'damaged')
    await assert.rejects(installKernel(select), /INVALID_KERNEL_EXECUTABLE/)
    await assert.rejects(py(), /INVALID_KERNEL_EXECUTABLE/)
    await publish({ version: '152.0.7977.82.11' })
    const second = (await py()).stdout.trim()
    assert.equal(await installKernel({ releaseChannel: 'preview' }), second)
    assert.notEqual(first, second)
    assert.equal(calls, 4)

    const kernels = path.join(root, 'kernels')
    const lock = version => path.join(kernels, `${item.host}-${version}-${item.sha256.slice(0, 16)}.install-lock`)
    const staleLock = async version => {
      const dir = lock(version)
      await mkdir(dir)
      await writeFile(path.join(dir, 'a'.repeat(32)), '')
      const old = new Date(Date.now() - 1000000)
      await utimes(dir, old, old)
    }
    const version12 = '152.0.7977.82.12'
    await publish({ version: version12 })
    await staleLock(version12)
    slow = true
    const threads = python(`
from concurrent.futures import ThreadPoolExecutor
from orbibrowser import install_kernel
import json
with ThreadPoolExecutor(max_workers=10) as pool:
    print(json.dumps(list(pool.map(lambda _: install_kernel(release_channel="preview"), range(10)))))
`)
    const [pyResults, ...jsResults] = await Promise.all([threads,
      ...Array.from({ length: 10 }, () => installKernel({ releaseChannel: 'preview' }))])
    const all = [...JSON.parse(pyResults.stdout), ...jsResults]
    assert.equal(all.length, 20)
    assert.equal(new Set(all).size, 1)
    assert.equal(calls, 5)
    slow = false
    const version13 = '152.0.7977.82.13'
    await publish({ version: version13 })
    await staleLock(version13)
    await py()
    assert.equal(calls, 6)
    assert.equal((await readdir(kernels)).length, 2)
    const version14 = '152.0.7977.82.14'
    await publish({ version: version14 })
    await writeFile(lock(version14), 'keep')
    await assert.rejects(installKernel({ releaseChannel: 'preview' }), /INVALID_KERNEL_CACHE/)
    await assert.rejects(py(), /INVALID_KERNEL_CACHE/)
    assert.equal(await readFile(lock(version14), 'utf8'), 'keep')
    assert.equal(calls, 6)
  })
