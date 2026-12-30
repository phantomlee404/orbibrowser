import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { launch } from 'orbibrowser'

test('no SDK CLI, invalid server addresses fail before bootstrap', async () => {
  assert.equal(JSON.parse(readFileSync('package.json')).bin, undefined)
  for (const coreUrl of ['tcp://example.org:9223','tcp://127.0.0.1:65536','tls://user@example.org:9223','']) {
    await assert.rejects(launch({coreUrl}), /INVALID_CORE_URL|TLS_REQUIRED/)
  }
})
test('non-TTY update notices repeat on stderr without terminal escapes', () => {
  const script = "import {notice} from './dist/typescript/notice.js'; for(let i=0;i<2;i++)notice('0.3.0','0.3.2')"
  const output = execFileSync(process.execPath,['--input-type=module','-e',
    "process.stderr.write=process.stdout.write.bind(process.stdout);"+script], {env:{...process.env,PATH:''},encoding:'utf8'})
  const cmd = process.platform === 'win32'
    ? '& "$env:LOCALAPPDATA\\OrbiBrowser\\bin\\orbi.exe"'
    : '~/.orbibrowser/bin/orbi'
  assert.equal(output.split('Run: ' + cmd + ' update').length, 3)
  assert.equal(output.split(cmd + ' setup').length, 3)
  assert.ok(!output.includes('\x1b'))
})
