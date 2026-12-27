import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { readEnvironment, writeEnvironment } from '../dist/typescript/environment.js'
import { installKernel } from '../dist/typescript/kernel.js'
import { host } from '../dist/typescript/host.js'
import { profilePath } from '../dist/typescript/profile.js'

const run = promisify(execFile)
const python = (code, ...args) => run(process.env.PYTHON ?? 'python3', ['-B', '-c', code, ...args])
const digest = data => createHash('sha256').update(data).digest('hex')
const cli = (args, env) => run(process.execPath, [fileURLToPath(new URL('../dist/cli/index.js', import.meta.url)), ...args],
  { env: { ...process.env, ...env } })

test('CLI privacy: reject unexpected flags and omit filesystem paths from errors', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orbi-private-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const env = { ORBI_CACHE_ROOT: path.join(root, 'file', 'directory') }
  await writeFile(path.join(root, 'file'), 'fixture')
  for (const flag of ['--channel=private-value', '--private-option']) {
    await assert.rejects(cli(['install', flag], env), e => e.stderr.trim() === 'orbi: UNKNOWN_OPTION')
  }
  await assert.rejects(cli(['install', '--channel'], env),
    e => e.stderr.trim() === 'orbi: MISSING_FLAG_VALUE: --channel')
  if (process.platform !== 'win32' && host) {
    await assert.rejects(cli(['list'], env), e => e.stderr.trim() === 'orbi: ENOTDIR')
  }
})

test('orbi CLI reports environments and upgrades only across major versions', {
  skip: !host
}, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orbi-cli-'))
  const old = { ...process.env }
  t.after(async () => {
    for (const key of ['ORBI_PROFILE_ROOT', 'ORBI_CACHE_ROOT', 'ORBI_RELEASE_MANIFEST']) {
      if (old[key] === undefined) delete process.env[key]
      else process.env[key] = old[key]
    }
    await rm(root, { recursive: true, maxRetries: 4, force: true })
  })
  const executable = host.startsWith('darwin-') ? 'OrbiBrowser.app/Contents/MacOS/OrbiBrowser'
    : host.startsWith('linux-') ? 'orbibrowser' : 'orbibrowser.exe'
  const zip = path.join(root, 'kernel.zip')
  await python(`
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w') as bundle:
    entry = zipfile.ZipInfo(sys.argv[2])
    entry.create_system = 3
    entry.external_attr = 0o100755 << 16
    bundle.writestr(entry, b'fixture-binary')
`, zip, executable)
  const archive = await readFile(zip)
  let calls = 0
  const server = createServer((req, res) => { calls++; res.end(archive) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const version = (major, revision) => `${major}.0.7977.82.${revision}`
  const item = (v) => ({
    host, channel: 'stable', version: v, url: `http://127.0.0.1:${server.address().port}/kernel.zip`,
    bytes: archive.length, sha256: digest(archive), executable,
    executableSha256: digest(Buffer.from('fixture-binary'))
  })
  const manifest = path.join(root, 'releases.json')
  await writeFile(manifest, JSON.stringify({ version: 1, releases: [
    item(version(159, 1)), item(version(99, 10)), item(version(159, 2)),
    { ...item(version(162, 1)), host: host === 'linux-arm64' ? 'linux-x64' : 'linux-arm64' },
    { ...item(version(161, 1)), channel: 'preview' },
    item(version(160, 1)), item(version(159, 3))
  ] }))
  const profileRoot = path.join(root, 'profiles')
  const cacheRoot = path.join(root, 'cache')
  await mkdir(profileRoot, { recursive: true, mode: 0o700 })
  await mkdir(cacheRoot, { recursive: true, mode: 0o700 })
  const env = { ORBI_PROFILE_ROOT: profileRoot, ORBI_CACHE_ROOT: cacheRoot, ORBI_RELEASE_MANIFEST: manifest }
  process.env.ORBI_PROFILE_ROOT = profileRoot
  process.env.ORBI_CACHE_ROOT = cacheRoot
  process.env.ORBI_RELEASE_MANIFEST = manifest
  const directory = await profilePath('work')
  await writeEnvironment(directory, { targetPlatform: 'windows', kernelVersion: version(159, 1) })

  // Keep the latest two patches per major line when installing a third one.
  for (const revision of [1, 2, 3]) await installKernel({ browserVersion: version(159, revision) })
  const cached = async () => (await import('node:fs/promises')).readdir(path.join(cacheRoot, 'kernels'))
  assert.equal((await cached()).length, 2)
  assert.ok((await cached()).some(name => name.includes(`-${version(159, 3)}-`)))
  assert.ok((await cached()).some(name => name.includes(`-${version(159, 2)}-`)))

  await assert.rejects(cli(['info', 'missing'], env), /PROFILE_NOT_FOUND/)
  const info = await cli(['info', 'work'], env)
  assert.match(info.stdout, /targetPlatform: windows/)
  assert.match(info.stdout, new RegExp(`kernelVersion: ${version(159, 1).replaceAll('.', '\\.')}`))

  assert.match((await cli(['install', '159'], env)).stdout, /kernel: 159\.0\.7977\.82\.3 \(stable\)/)
  assert.match((await cli(['upgrade'], env)).stdout, /kernel: 160\.0\.7977\.82\.1 \(stable\)/)
  assert.match((await cli(['install'], env)).stdout, /kernel: 160\.0\.7977\.82\.1 \(stable\)/)
  assert.equal(calls, 4)
  assert.equal((await readEnvironment(directory)).kernelVersion, version(159, 1))
  const offline = { ...env, ORBI_RELEASE_MANIFEST: path.join(root, 'not-present') }
  const listed = await cli(['list'], offline)
  assert.deepEqual(listed.stdout.trim().split(/\r?\n/),
    [`host: ${host}`, version(160, 1), version(159, 3), version(159, 2)])
  await assert.rejects(cli(['install', '162'], env), /KERNEL_NOT_PUBLISHED/)
  await assert.rejects(cli(['install', '159', '160'], env), /USAGE/)
  await assert.rejects(cli(['upgrade', '--kernel', '159'], env), /UNKNOWN_OPTION/)
  await assert.rejects(cli(['install', '--channel', 'stable', '--channel', 'preview'], env), /DUPLICATE_OPTION/)
  await assert.rejects(cli(['install', '--platform', 'windows'], env), /UNKNOWN_OPTION/)

  const upgraded = await cli(['upgrade', 'work', '--kernel', '160'], env)
  assert.match(upgraded.stdout, new RegExp(`kernel: ${version(159, 1).replaceAll('.', '\\.')} -> ${version(160, 1).replaceAll('.', '\\.')}`))
  assert.deepEqual(await readEnvironment(directory),
    { version: 1, targetPlatform: 'windows', kernelVersion: version(160, 1) })
  assert.ok((await readFile(upgraded.stdout.match(/executable: (.+)/)[1].trim())).length > 0)
  assert.equal(calls, 4)
  const afterUpgrade = await cached()
  assert.equal(afterUpgrade.length, 3)
  assert.ok(afterUpgrade.some(name => name.includes(`-${version(160, 1)}-`)))
  assert.ok(afterUpgrade.some(name => name.includes(`-${version(159, 3)}-`)))
  assert.ok(afterUpgrade.some(name => name.includes(`-${version(159, 2)}-`)))

  await assert.rejects(cli(['upgrade', 'work', '--kernel', '159'], env), /KERNEL_DOWNGRADE_NOT_ALLOWED/)
  await assert.rejects(cli(['upgrade', 'work', '--kernel', '160'], env), /KERNEL_UPGRADE_NOT_REQUIRED/)
  await assert.rejects(cli(['upgrade', 'work', '--kernel', '161'], env), /KERNEL_NOT_PUBLISHED/)
  assert.equal((await readEnvironment(directory)).kernelVersion, version(160, 1))
  const preview = await cli(['install', '--channel', 'preview'], env)
  assert.match(preview.stdout, /kernel: 161\.0\.7977\.82\.1 \(preview\)/)
  assert.equal(calls, 5)
})
