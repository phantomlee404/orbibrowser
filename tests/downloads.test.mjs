import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
import { tryLock } from 'fs-native-extensions'
import { host } from '../dist/typescript/host.js'

const run = promisify(execFile)
const sha = data => createHash('sha256').update(data).digest('hex')
const cwd = fileURLToPath(new URL('../', import.meta.url))

// Use the actual managed installers, not a browser or a live authorization.
test('four cold SDK processes share verified downloads and warm launches are quiet', { skip: !host }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'orbi-cold-'))
  const env = { ...process.env, ORBI_CACHE_ROOT: root, ORBI_FONT_ROOT: path.join(root, 'fonts'),
    ORBI_RELEASE_MANIFEST: path.join(root, 'manifest.json'), ORBI_PREFETCH_FONTS: '1' }
  delete env.ORBI_EXECUTABLE_PATH
  delete env.ORBI_LICENSE_KEY
  // Target the interpreter, not a launcher shim that could leave the owner running.
  const interpreter = await run(process.env.PYTHON ?? 'python3', ['-c', 'import sys; print(sys.executable)'])
  const python = code => run(interpreter.stdout.trim(), ['-B', '-c', code], { cwd: path.join(cwd, 'python'), env, timeout: 20000 })
  const node = code => run(process.execPath, ['--input-type=module', '-e', code], { cwd, env, timeout: 20000 })
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }))
  await python(`
import os, zipfile
entry = zipfile.ZipInfo("fixture")
entry.create_system = 3
entry.external_attr = 0o100755 << 16
with zipfile.ZipFile(os.path.join(os.environ['ORBI_CACHE_ROOT'], 'test.zip'), 'w') as z:
    z.writestr(entry, b'x' * 65536)
`)
  const archive = await readFile(path.join(root, 'test.zip'))
  const font = Buffer.alloc(32768, 42)
  const catalog = gzipSync(JSON.stringify({ version: 1, files: [{
    name: 'sample.ttf', sha256: sha(font), sizeBytes: font.length,
    faces: [{ index: 0, family: 'Sample', fullName: 'Sample Regular', postScriptName: 'Sample' }]
  }] }))
  const payloads = []
  let holdNext
  const server = createServer((req, res) => {
    if (req.url.endsWith('/catalog')) return res.end(catalog)
    payloads.push(req.url)
    const data = req.url.startsWith('/test.zip') ? archive : font
    const middle = Math.floor(data.length / 2)
    res.write(data.subarray(0, middle))
    if (holdNext) {
      holdNext(res)
      holdNext = null
      return
    }
    setTimeout(() => res.end(data.subarray(middle)), 750)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  env.ORBI_FONT_BASE_URL = `http://127.0.0.1:${server.address().port}`
  await writeFile(env.ORBI_RELEASE_MANIFEST, JSON.stringify({ version: 1, releases: [{
    host, channel: 'stable', version: '159.0.1.1.1', executable: 'fixture',
    executableSha256: sha(Buffer.alloc(65536, 'x')), sha256: sha(archive), bytes: archive.length,
    url: env.ORBI_FONT_BASE_URL + '/test.zip?label=private-value'
  }] }))
  const js = () => node(`
import { prepareRuntime } from './dist/typescript/runtime.js'
const ready = await prepareRuntime({kernel:{}, request:{stableOptions:{platform:'android'}}})
console.log(ready.targetPlatform)
`)
  const py = () => python(`
from orbibrowser._runtime import prepare_runtime
print(prepare_runtime({"kernel": {}, "request": {"stableOptions": {"platform": "android"}}})["target_platform"])
`)
  const cold = await Promise.all([js(), py(), py(), js()])
  assert.equal(payloads.length, 2)
  assert.match(payloads[0], /^\/test\.zip/)
  assert.match(payloads[1], /^\/fonts\/android\/objects\//)
  for (const result of cold) assert.equal(result.stdout.trim(), 'android')
  for (const label of ['kernel', 'Android fonts']) {
    const owners = cold.filter(result => result.stderr.includes('Downloading ' + label))
    assert.equal(owners.length, 1)
    const waiting = cold.filter(result => result.stderr.includes('Shared download: ' + label))
    assert.equal(waiting.length, 3)
    for (const { stderr } of waiting) assert.doesNotMatch(stderr, /private-value|127\.0\.0\.1/)
    assert.match(owners[0].stderr, /100%/)
    assert.doesNotMatch(owners[0].stderr, /private-value|127\.0\.0\.1/)
  }
  assert.match(cold.map(r => r.stderr).join(''), /Verifying kernel archive\n.*Extracting kernel/)
  // Block all kernel locks and font writers. Warm launches must still complete.
  const handle = await open(path.join(env.ORBI_FONT_ROOT, 'android', '.sync.guard'), 'r+')
  const kernel = await open(path.join(root, `.${host}-159.0.1.1.1-${sha(archive).slice(0, 16)}.guard`), 'r+')
  let warm
  try {
    const length = process.platform === 'darwin' ? 0 : 1
    assert.ok(tryLock(kernel.fd, 0, length))
    assert.ok(tryLock(handle.fd, 0, length, { shared: true }))
    warm = await Promise.race([Promise.all([js(), py(), js(), py()]),
      delay(5000, null, { ref: false }).then(() => { throw Error('warm launches serialized') })])
  } finally { await Promise.all([handle.close(), kernel.close()]) }
  assert.ok(warm.every(result => result.stderr === ''))
  assert.equal(payloads.length, 2)

  // Stop a real installer halfway through the payload. The other SDK must
  // take over without deleting lock files or advancing the clock.
  for (const [label, start, retry] of [['kernel', js, py], ['Android fonts', py, js]]) {
    await t.test('take over interrupted ' + label, async () => {
      const key = label === 'kernel' ? 'ORBI_CACHE_ROOT' : 'ORBI_FONT_ROOT'
      env[key] = path.join(root, 'interrupted-' + key)
      const before = payloads.length
      const halfway = new Promise(resolve => { holdNext = resolve })
      const owner = start()
      const stopped = owner.catch(error => error)
      let response, waiter
      try {
        response = await Promise.race([halfway, stopped.then(() => { throw Error('owner exited early') })])
        waiter = retry()
        const output = await Promise.race([once(waiter.child.stderr, 'data'),
          waiter.then(() => { throw Error('waiter skipped lock') })])
        assert.ok(output[0].toString().includes('Shared download: ' + label))
        assert.ok(owner.child.kill('SIGKILL'))
        // Leave the old transfer open while the replacement installs.
        const exit = await stopped
        if (process.platform !== 'win32') assert.equal(exit.signal, 'SIGKILL')
        const result = await waiter
        assert.equal(result.stdout.trim(), 'android')
        assert.ok(result.stderr.includes('Downloading ' + label))
        assert.equal(payloads.length - before, 2)
      } finally {
        owner.child.kill()
        response?.destroy()
        waiter?.child.kill()
        await Promise.allSettled([owner, waiter])
      }
    })
  }

  // A detached prefetch must not hold open the caller's stdio or redownload the active pack.
  const warmJS = () => node("import { prefetchFonts } from './dist/typescript/fonts.js'; prefetchFonts('android')")
  const warmPy = () => python("from orbibrowser._fonts import prefetch_fonts; prefetch_fonts('android')")
  const afterRecovery = payloads.length
  env.ORBI_PREFETCH_FONTS = '0'
  await Promise.all([warmJS(), warmPy()])
  await delay(300)
  assert.equal(payloads.length, afterRecovery)
  env.ORBI_PREFETCH_FONTS = '1'
  for (const start of [warmJS, warmPy]) {
    const before = payloads.length
    const results = await Promise.all([start(), start()])
    assert.ok(results.every(r => !r.stderr && !r.stdout))
    for (const folder of ['windows', 'mac']) {
      const dir = path.join(env.ORBI_FONT_ROOT, folder)
      for (let i = 0; i < 200 && !existsSync(path.join(dir, 'catalog')); i++) {
        await delay(50)
      }
      assert.deepEqual(await readFile(path.join(dir, 'sample.ttf')), font)
    }
    assert.deepEqual(payloads.slice(before).map(url => url.split('/')[2]).sort(), ['mac', 'windows'])
    for (const folder of ['windows', 'mac']) await rm(path.join(env.ORBI_FONT_ROOT, folder), { recursive: true })
  }
})
