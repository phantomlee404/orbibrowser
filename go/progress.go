package orbibrowser

import (
	"fmt"
	"io"
	"os"
	"strings"
	"time"
)

func stage(message string) {
	fmt.Fprintln(os.Stderr, "[OrbiBrowser]", message)
}

// Observe the bytes already being copied, without logging paths or URLs.
type downloadProgress struct {
	guard             *cacheGuard
	quiet             bool
	label             string
	total, done, last int64
	tty               bool
	next              time.Time
}

func newProgress(label string, total int64, guard *cacheGuard, quiet bool) *downloadProgress {
	info, err := os.Stderr.Stat()
	p := &downloadProgress{guard: guard, quiet: quiet, label: label, total: total, last: -10, tty: err == nil && info.Mode()&os.ModeCharDevice != 0}
	p.show()
	return p
}

func (p *downloadProgress) reader(source io.Reader) io.Reader {
	if p == nil {
		return source
	}
	return io.TeeReader(source, p)
}

func (p *downloadProgress) Write(data []byte) (int, error) {
	p.done += int64(len(data))
	if p.done >= p.total || time.Now().After(p.next) {
		p.show()
	}
	return len(data), nil
}

func (p *downloadProgress) show() {
	p.next = time.Now().Add(250 * time.Millisecond)
	percent := min(int64(100), p.done*100/p.total)
	if percent <= p.last || (!p.tty && percent/10 == p.last/10) {
		return
	}
	p.last = percent
	p.guard.publish(byte(percent + 1))
	if p.quiet {
		return
	}
	n := int(percent / 5)
	line := fmt.Sprintf("Downloading %s [%s%s] %3d%%", p.label, strings.Repeat("#", n), strings.Repeat("-", 20-n), percent)
	if p.tty {
		fmt.Fprint(os.Stderr, "\r[OrbiBrowser] ", line)
		if percent == 100 {
			fmt.Fprintln(os.Stderr)
		}
	} else {
		stage(line)
	}
}

func (p *downloadProgress) closeLine() {
	if p != nil && !p.quiet && p.tty && p.last < 100 {
		fmt.Fprintln(os.Stderr)
	}
}
