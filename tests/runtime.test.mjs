import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { gunzipSync, gzipSync } from 'node:zlib'
import { syncFonts } from '../dist/typescript/fonts.js'
import { readEnvironment, writeEnvironment } from '../dist/typescript/environment.js'
import { executable, selectRelease } from '../dist/typescript/kernel.js'
import { prepareRuntime } from '../dist/typescript/runtime.js'
import { profilePath } from '../dist/typescript/profile.js'

const python = (code, env = {}, ...args) => promisify(execFile)(
  process.env.PYTHON ?? 'python3', ['-B', '-c', code, ...args],
  { cwd: fileURLToPath(new URL('../python/', import.meta.url)), env: { ...process.env, ...env } })
const sha = data => createHash('sha256').update(data).digest('hex')
const fixture = (name, data) => ({
  name,
  sizeBytes: data.length,
  sha256: sha(data),
  faces: [{ index: 0, family: name, fullName: `${name} Regular`, postScriptName: name.replace(/\W/g, '') }]
})
const catalog = (version, entries) => gzipSync(Buffer.from(JSON.stringify({ version, files: entries })))

const release = (host, version, sha256 = 'a'.repeat(64)) => ({
  host, channel: 'stable', version, url: `https://download.orbibrowser.com/kernels/fixture-${version}.zip`,
  bytes: 100, sha256, executable: host.startsWith('linux-') ? 'orbibrowser' :
    host.startsWith('darwin-') ? 'OrbiBrowser.app/Contents/MacOS/OrbiBrowser' : 'orbibrowser.exe',
  executableSha256: 'b'.repeat(64)
})

async function withEnv(values, work) {
  const old = {}
  for (const [key, value] of Object.entries(values)) {
    old[key] = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try { return await work() }
  finally {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test('a local executable is independent of managed installation and metadata lookup', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orbi-dev-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }))
  const manifest = path.join(root, 'releases.json')
  const host = `${process.platform}-${process.arch}`
  const item = { ...release(host, '159.0.8154.112.1'), url: 'http://127.0.0.1:1/fixture.zip' }
  await writeFile(manifest, JSON.stringify({ version: 1, releases: [item] }))
  await withEnv({
    ORBI_CACHE_ROOT: root, ORBI_RELEASE_MANIFEST: manifest, ORBI_EXECUTABLE_PATH: process.execPath
  }, async () => {
    assert.equal(await executable({}), process.execPath)
    await assert.rejects(executable({ browserVersion: '159' }), /KERNEL_SELECTION_CONFLICT/)
    assert.equal((await selectRelease()).version, item.version)
    const resolved = await python(`
from orbibrowser._kernel import executable, select_release
assert select_release()["version"] == "159.0.8154.112.1"
print(executable({}))
`)
    assert.equal(resolved.stdout.trim(), process.execPath)

  })
})

test('environment metadata and patch-level kernel resolution stay consistent across JS and Python', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orbi-env-'))
  const profileRoot = path.join(root, 'profiles')
  const fontRoot = path.join(root, 'fonts')
  const old = { ...process.env }
  t.after(async () => {
    for (const key of ['ORBI_PROFILE_ROOT', 'ORBI_FONT_ROOT', 'ORBI_FONT_BASE_URL', 'ORBI_RELEASE_MANIFEST', 'ORBI_EXECUTABLE_PATH']) {
      if (old[key] === undefined) delete process.env[key]
      else process.env[key] = old[key]
    }
    await rm(root, { recursive: true, force: true, maxRetries: 4 })
  })
  await mkdir(profileRoot, { recursive: true, mode: 0o700 })
  await mkdir(path.join(fontRoot, 'windows'), { recursive: true, mode: 0o700 })
  const bytes = Buffer.from('fontfixture!')
  const entry = fixture('alpha.ttf', bytes)
  await writeFile(path.join(fontRoot, 'windows', 'catalog'),
    catalog(1, [entry]))
  await writeFile(path.join(fontRoot, 'windows', 'alpha.ttf'), bytes)
  const manifest = path.join(root, 'releases.json')
  const host = `${process.platform}-${process.arch}`
  await writeFile(manifest, JSON.stringify({ version: 1, releases: [
    release(host, '160.0.1.1.1'),
    release(host, '159.0.8154.112.2'),
    release(host, '159.0.8154.112.1')
  ] }))
  process.env.ORBI_PROFILE_ROOT = profileRoot
  process.env.ORBI_FONT_ROOT = fontRoot
  process.env.ORBI_FONT_BASE_URL = 'http://127.0.0.1:1'
  process.env.ORBI_RELEASE_MANIFEST = manifest
  delete process.env.ORBI_EXECUTABLE_PATH

  const name = 'work'
  const directory = await profilePath(name)
  await writeEnvironment(directory, { targetPlatform: 'windows', kernelVersion: '159.0.8154.112.1' })
  const prepared = { directory, profile: name, request: { stableOptions: { platform: 'windows' }, runtime: {} }, kernel: {} }
  const resolve = prepared => prepareRuntime(prepared, async (_selection, item) => item.executable)
  await assert.rejects(prepareRuntime({ ...prepared }, async () => { throw Error('INVALID_KERNEL_ARCHIVE') }),
    /INVALID_KERNEL_ARCHIVE/)
  assert.equal((await readEnvironment(directory)).kernelVersion, '159.0.8154.112.1')

  const exact = { ...prepared, kernel: { browserVersion: '159.0.8154.112.1' } }
  await resolve(exact)
  assert.equal(exact.kernel.browserVersion, '159.0.8154.112.1')
  await resolve(prepared)
  await assert.rejects(resolve(exact), /ENV_KERNEL_MISMATCH/)
  assert.equal(prepared.kernel.browserVersion, '159.0.8154.112.2')
  assert.deepEqual(await readEnvironment(directory),
    { version: 1, targetPlatform: 'windows', kernelVersion: '159.0.8154.112.2' })

  const mismatch = { directory, profile: name, request: { stableOptions: { platform: 'windows' }, runtime: {} }, kernel: { browserVersion: '160' } }
  await assert.rejects(resolve(mismatch), error => {
    assert.equal(error.code, 'ENV_KERNEL_MISMATCH')
    assert.match(error.message, /environment kernel 159\.0\.8154\.112\.2/)
    assert.match(error.message, /requested kernel 160\.0\.1\.1\.1/)
    assert.match(error.message, /orbi upgrade work --kernel 160/)
    return true
  })

  // A new profile defaults to the latest major, while an explicit major pins it.
  const fresh = await profilePath('fresh')
  const newProfile = { directory: fresh, profile: 'fresh', request: { stableOptions: { platform: 'windows' }, runtime: {} }, kernel: {} }
  await resolve(newProfile)
  assert.equal(newProfile.kernel.browserVersion, '160.0.1.1.1')
  assert.equal((await readEnvironment(fresh)).kernelVersion, '160.0.1.1.1')
  const pinned = await profilePath('pinned')
  const pinnedProfile = { directory: pinned, profile: 'pinned', request: { stableOptions: { platform: 'windows' }, runtime: {} }, kernel: { browserVersion: '159' } }
  await resolve(pinnedProfile)
  assert.equal(pinnedProfile.kernel.browserVersion, '159.0.8154.112.2')

  // An older profile with an identity but no metadata stays on the major line
  // recorded by Chromium instead of silently jumping to the newest major.
  const legacy = await profilePath('legacy')
  const legacyRecord = JSON.stringify({ stableOptions: { platform: 'windows' } })
  await writeFile(path.join(legacy, '.orbi-identity'), sha(legacyRecord) + legacyRecord)
  await writeFile(path.join(legacy, 'Last Version'), '159.0.8154.112\n')
  const legacyPrepared = { directory: legacy, profile: 'legacy', request: { stableOptions: { platform: 'windows' }, runtime: {} }, kernel: {} }
  await resolve(legacyPrepared)
  assert.equal(legacyPrepared.kernel.browserVersion, '159.0.8154.112.2')
  assert.deepEqual(await readEnvironment(legacy),
    { version: 1, targetPlatform: 'windows', kernelVersion: '159.0.8154.112.2' })

  // Python shares the same metadata format and resolves the same patch.
  const out = await python(`
import json
from orbibrowser._environment import read_environment, write_environment
from orbibrowser._runtime import prepare_runtime
from pathlib import Path
import os, tempfile
root = Path(tempfile.mkdtemp())
d = root / 'profiles' / 'p'
import hashlib
d = root / hashlib.sha256(b'work').hexdigest()
d.mkdir(mode=0o700, parents=True)
write_environment(d, {'targetPlatform': 'windows', 'kernelVersion': '159.0.8154.112.1'})
prepared = {'directory': d, 'profile': 'work', 'request': {'stableOptions': {'platform': 'windows'}, 'runtime': {}}, 'kernel': {}}
from unittest.mock import patch
with patch("orbibrowser._kernel._install", return_value="fixture"):
    prepare_runtime(prepared)
print(json.dumps({'kernel': prepared['kernel'], 'env': read_environment(d)}))
`, {
    ORBI_PROFILE_ROOT: profileRoot,
    ORBI_FONT_ROOT: fontRoot,
    ORBI_FONT_BASE_URL: 'http://127.0.0.1:1',
    ORBI_RELEASE_MANIFEST: manifest
  })
  const py = JSON.parse(out.stdout)
  assert.equal(py.kernel.browserVersion, '159.0.8154.112.2')
  assert.equal(py.env.kernelVersion, '159.0.8154.112.2')
})

test('font sync downloads only missing or changed files, replaces atomically and supports offline reuse', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orbi-fonts-'))
  const old = { ...process.env }
  t.after(async () => {
    for (const key of ['ORBI_FONT_ROOT', 'ORBI_FONT_BASE_URL']) {
      if (old[key] === undefined) delete process.env[key]
      else process.env[key] = old[key]
    }
    await rm(root, { recursive: true, force: true, maxRetries: 4 })
  })
  const alpha1 = Buffer.from('alpha-font-v1')
  const beta1 = Buffer.from('beta-font-v11')
  const alpha2 = Buffer.from('alpha-font-v2')
  const gamma1 = Buffer.from('gamma-font-v1')
  const objects = new Map()
  const add = data => { objects.set(sha(data), data); return data }
  for (const data of [alpha1, beta1, alpha2, gamma1]) add(data)
  const entries = {
    1: [fixture('alpha.ttf', alpha1), fixture('beta.ttf', beta1)],
    2: [fixture('alpha.ttf', alpha2), fixture('gamma.ttf', gamma1)]
  }
  let currentVersion = 1
  let calls = []
  let brokenObject = false
  let brokenCatalog = false
  const server = createServer((req, res) => {
    calls.push(req.url)
    if (req.url === '/fonts/windows/catalog') {
      if (brokenCatalog) { res.end('not gzip'); return }
      res.end(catalog(currentVersion, entries[currentVersion]))
      return
    }
    const match = /^\/fonts\/windows\/objects\/([0-9a-f]{64})$/.exec(req.url)
    if (match && objects.has(match[1])) {
      if (brokenObject) res.end(Buffer.from('damaged'))
      else res.end(objects.get(match[1]))
      return
    }
    res.statusCode = 404; res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  process.env.ORBI_FONT_ROOT = root
  process.env.ORBI_FONT_BASE_URL = `http://127.0.0.1:${server.address().port}`

  const first = await syncFonts({ platform: 'windows' })
  assert.deepEqual(first, { updated: true, offline: false, version: 1, files: 2, downloaded: 2 })
  assert.deepEqual(await readFile(path.join(root, 'windows', 'alpha.ttf')), alpha1)
  assert.deepEqual(await readFile(path.join(root, 'windows', 'beta.ttf')), beta1)
  assert.equal(JSON.parse(gunzipSync(await readFile(path.join(root, 'windows', 'catalog'))).toString()).version, 1)

  // Python accepts the same layout and needs no font downloads.
  const pyFirst = await python(`
import json
from orbibrowser._fonts import sync_fonts
print(json.dumps(sync_fonts(platform="windows")))
`)
  assert.equal(JSON.parse(pyFirst.stdout).downloaded, 0)
  const before = calls.filter(url => url.includes('/objects/')).length
  const second = await syncFonts({ platform: 'windows' })
  assert.equal(second.downloaded, 0)
  assert.equal(second.updated, false)
  assert.equal(calls.filter(url => url.includes('/objects/')).length, before)

  // A damaged local file is repaired without touching the unchanged file.
  await writeFile(path.join(root, 'windows', 'alpha.ttf'), Buffer.from('damaged-local!'))
  const repaired = await syncFonts({ platform: 'windows' })
  assert.equal(repaired.downloaded, 1)
  assert.deepEqual(await readFile(path.join(root, 'windows', 'alpha.ttf')), alpha1)

  // A new catalog replaces same-name changed content and removes old files.
  currentVersion = 2
  const changed = await syncFonts({ platform: 'windows' })
  assert.deepEqual(changed, { updated: true, offline: false, version: 2, files: 2, downloaded: 2 })
  assert.deepEqual(await readFile(path.join(root, 'windows', 'alpha.ttf')), alpha2)
  assert.deepEqual(await readFile(path.join(root, 'windows', 'gamma.ttf')), gamma1)
  await assert.rejects(readFile(path.join(root, 'windows', 'beta.ttf')), /ENOENT/)
  const updatedCatalog = await readFile(path.join(root, 'windows', 'catalog'))
  assert.equal(JSON.parse(gunzipSync(updatedCatalog).toString()).version, 2)

  // A failed replacement never publishes a partial new file or catalog.
  await writeFile(path.join(root, 'windows', 'alpha.ttf'), Buffer.from('local-old!!'))
  brokenObject = true
  const previousCatalog = await readFile(path.join(root, 'windows', 'catalog'))
  await assert.rejects(syncFonts({ platform: 'windows' }), /INVALID_FONT_FILE/)
  assert.deepEqual(await readFile(path.join(root, 'windows', 'catalog')), previousCatalog)
  await assert.rejects(readFile(path.join(root, 'windows', 'alpha.ttf.new')), /ENOENT/)
  brokenObject = false
  await writeFile(path.join(root, 'windows', 'alpha.ttf'), alpha2)

  // Offline fallback only works when the local catalog and all files are valid.
  const offline = await withEnv({ ORBI_FONT_BASE_URL: 'http://127.0.0.1:1' }, () => syncFonts({ platform: 'windows' }))
  assert.equal(offline.offline, true)
  assert.equal(offline.version, 2)
  await writeFile(path.join(root, 'windows', 'alpha.ttf'), Buffer.from('broken-offline!'))
  await assert.rejects(withEnv({ ORBI_FONT_BASE_URL: 'http://127.0.0.1:1' }, () => syncFonts({ platform: 'windows' })),
    /FONT_CATALOG_UNAVAILABLE/)
  brokenCatalog = true
  await writeFile(path.join(root, 'windows', 'alpha.ttf'), alpha2)
  await assert.rejects(syncFonts({ platform: 'windows' }), /INVALID_FONT_CATALOG/)
  brokenCatalog = false

  // Python can also update to a newer catalog and replace files.
  currentVersion = 1
  const pyBack = await python(`import json
from orbibrowser._fonts import sync_fonts
print(json.dumps(sync_fonts(platform="windows")))`)
  assert.equal(JSON.parse(pyBack.stdout).downloaded, 2)
  assert.deepEqual(await readFile(path.join(root, 'windows', 'catalog')), catalog(1, entries[1]))
  // A valid gzip header followed by an invalid DEFLATE block must be repairable.
  const damaged = catalog(1, entries[1])
  damaged[10] = 0x07
  await writeFile(path.join(root, 'windows', 'catalog'), damaged)
  currentVersion = 2
  const pyUpdate = await python(`import json
from orbibrowser._fonts import sync_fonts
print(json.dumps(sync_fonts(platform="windows")))`)
  assert.equal(JSON.parse(pyUpdate.stdout).downloaded, 2)
  assert.deepEqual(await readFile(path.join(root, 'windows', 'catalog')), catalog(2, entries[2]))
})
