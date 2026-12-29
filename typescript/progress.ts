import { lstatSync } from 'node:fs'

// Only show validated labels and byte progress, never URLs or local paths.
export function stage(message: string) {
  process.stderr.write('[OrbiBrowser] ' + message + '\n')
}

export class Progress {
  private done = 0
  private last = -10

  constructor(private label: string, private total: number,
    private publish: (value: number) => void, private quiet = false) {
    if (total > 0) this.advance(0)
  }

  advance(size: number) {
    const percent = Math.min(100, Math.floor(size * 100 / this.total))
    const tty = process.stderr.isTTY
    if (percent <= this.last || (!tty && Math.floor(this.last / 10) === Math.floor(percent / 10))) return
    this.last = percent
    this.publish(percent + 1)
    if (this.quiet) return
    const blocks = Math.floor(percent / 5)
    const bar = '#'.repeat(blocks) + '-'.repeat(20 - blocks)
    const line = `Downloading ${this.label} [${bar}] ${String(percent).padStart(3)}%`
    if (tty) process.stderr.write('\r[OrbiBrowser] ' + line + (percent === 100 ? '\n' : ''))
    else stage(line)
  }

  async track(file: string, size: number, transfer: () => Promise<void>) {
    const timer = setInterval(() => {
      try { this.advance(this.done + Math.min(size, lstatSync(file).size)) }
      catch { /* curl may not have created the output yet. */ }
    }, 250)
    try {
      await transfer()
      this.done += size
      this.advance(this.done)
    } catch (error) {
      if (!this.quiet && process.stderr.isTTY && this.last < 100) process.stderr.write('\n')
      throw error
    } finally {
      clearInterval(timer)
    }
  }
}
