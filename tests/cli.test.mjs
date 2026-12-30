import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { readEnvironment, writeEnvironment } from '../dist/typescript/environment.js'
import { installKernel } from '../dist/typescript/kernel.js'
import { host } from '../dist/typescript/host.js'
import { profilePath } from '../dist/typescript/profile.js'

const run = promisify(execFile)
const python = (code, ...args) => run(process.env.PYTHON ?? 'python3', ['-B', '-c', code, ...args])
const digest = data => createHash('sha256').update(data).digest('hex')
import { upgradeEnvironment, environmentInfo } from '../dist/typescript/upgrade.js'

test('SDK reports environments and upgrades only across major versions', {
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

  await assert.rejects(environmentInfo('missing'), /PROFILE_NOT_FOUND/)
  const info = await environmentInfo('work')
  assert.equal(info.targetPlatform, 'windows')
  assert.equal(info.kernelVersion, version(159, 1))
  await installKernel({browserVersion:'159'})
  await installKernel()
  assert.equal(calls,4)
  await assert.rejects(installKernel({browserVersion:'162'}), /KERNEL_NOT_PUBLISHED/)
  const upgrade = kernel => upgradeEnvironment({profile:'work', kernel})
  const upgraded = await upgrade('160')
  assert.equal(upgraded.from, version(159, 1))
  assert.equal(upgraded.to, version(160, 1))
  assert.ok((await readFile(upgraded.executable)).length > 0)
  assert.equal((await cached()).length, 3)
  await assert.rejects(upgrade('159'), /KERNEL_DOWNGRADE_NOT_ALLOWED/)
  await assert.rejects(upgrade('160'), /KERNEL_UPGRADE_NOT_REQUIRED/)
  await assert.rejects(upgrade('161'), /KERNEL_NOT_PUBLISHED/)
  assert.equal((await readEnvironment(directory)).kernelVersion, version(160, 1))
  await installKernel({releaseChannel:'preview'})
  assert.equal(calls, 5)
})
