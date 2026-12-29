import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { host } from '../dist/typescript/host.js'

test('offline diagnostics and conservative cache cleanup', { skip: !host }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cli-cache-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const env = { ...process.env, HOME: home, USERPROFILE: home,
    ORBI_CORE_HOME: path.join(home, 'runtime'), ORBI_CORE_PATH: process.execPath,
    ORBI_EXECUTABLE_PATH: process.execPath, ORBI_CACHE_ROOT: path.join(home, 'cache'),
    ORBI_FONT_ROOT: path.join(home, 'fonts') }
  const run = async (...args) => {
    const {stdout} = await promisify(execFile)(process.execPath, [
      fileURLToPath(new URL('../dist/cli/index.js', import.meta.url)), ...args], {env})
    assert.ok(!stdout.includes(home))
    return JSON.parse(stdout)
  }
  const cores = [], bundles = []
  const old = new Date(Date.now()-40*86400000)
  const data = 'synthetic binary'
  const digest = createHash('sha256').update(data).digest('hex')
  for (let i=1; i<=4; i++) {
    const dir = path.join(home, '.orbibrowser/core/v1', '1.0.'+i, digest)
    await mkdir(dir,{recursive:true})
    const file = path.join(dir,'orbi-core-'+host+(process.platform==='win32'?'.exe':''))
    await writeFile(file, i===1?'wrong':data)
    await utimes(file,old,old)
    cores.push(file)
    const name = host+'-159.0.1.1.'+i+'-'+digest.slice(0,16)
    const bundle = path.join(env.ORBI_CACHE_ROOT,'kernels',name)
    await mkdir(bundle,{recursive:true})
    if (i !== 1) await writeFile(path.join(bundle,'.orbi-bundle'),name)
    await utimes(bundle,old,old)
    bundles.push(bundle)
  }
  assert.equal((await run('doctor')).ok,true)
  assert.equal((await run('cache','list')).kernels.length,4)
  const plan = await run('cache','clean')
  assert.equal(plan.apply,false)
  assert.equal(plan.entries.length,2)
  assert.ok([...cores,...bundles].every(existsSync))
  assert.deepEqual((await run('cache','clean','apply')).entries,plan.entries)
  for (const group of [cores,bundles]) assert.deepEqual(group.map(p=>existsSync(p)),[true,false,true,true])
  assert.equal(existsSync(env.ORBI_CORE_HOME),false)
})
