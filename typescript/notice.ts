import { realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const win = process.platform === 'win32'
export function binary() {
  if (!win) return path.join(os.homedir(), '.orbibrowser/bin/orbi')
  const root = process.env.LOCALAPPDATA
  if (!root || !path.isAbsolute(root)) throw Error('INVALID_CORE_CACHE')
  return path.join(root, 'OrbiBrowser/bin/orbi.exe')
}
function globalCommand() {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue
    try { return realpathSync(path.join(dir, win ? 'orbi.exe' : 'orbi')) === realpathSync(binary()) }
    catch { /* no executable in this directory */ }
  }
  return false
}
export function notice(version: string, latest?: string) {
  if (![version, latest ?? version].every(s => /^\d+\.\d+\.\d+$/.test(s))) return
  const enabled = globalCommand()
  const cmd = enabled ? 'orbi' : win ? '& "$env:LOCALAPPDATA\\OrbiBrowser\\bin\\orbi.exe"' : '~/.orbibrowser/bin/orbi'
  const lines: [number, string][] = latest
    ? [[93, 'Orbi update available: ' + version + ' → ' + latest], [96, 'Run: ' + cmd + ' update']]
    : [[92, '✓ Orbi ' + version + ' installed successfully.']]
  if (!enabled) lines.push([93, "💡 Enable the global 'orbi' command"], [96, cmd + ' setup'])
  const color = process.stderr.isTTY && process.env.TERM !== 'dumb'
  const paint = (c: number, s: string) => color ? '\x1b[1;' + c + 'm' + s + '\x1b[0m' : s
  const output: string[] = []
  if (!latest) output.push(paint(...lines.shift()!))
  if (color && lines.length) {
    // These messages are ASCII except for the one-cell arrow and two-cell bulb.
    const width = Math.max(50, ...lines.map(([, s]) => s.length + 4))
    if (output.length) output.push('')
    output.push(paint(96, '╭' + '─'.repeat(width) + '╮'))
    for (const [c, s] of lines) {
      if (s.endsWith(' setup')) output.push(paint(96, '│' + ' '.repeat(width) + '│'))
      output.push(paint(96, '│  ') + paint(c, s) + paint(96, ' '.repeat(width - 2 - s.length) + '│'))
    }
    output.push(paint(96, '╰' + '─'.repeat(width) + '╯'))
  } else output.push(...lines.map(([, s]) => s))
  process.stderr.write(output.join('\n') + '\n')
}
