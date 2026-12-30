package orbibrowser

import (
	"strings"
	"testing"
)

func TestNotices(t *testing.T) {
	const cmd = "~/.orbibrowser/bin/orbi"
	first := formatNotice("0.3.0", "", cmd, true)
	for _, s := range []string{"✓ Orbi 0.3.0 installed successfully.", "╭", "╯", cmd + " setup", "\x1b["} {
		if !strings.Contains(first, s) {
			t.Fatal(first)
		}
	}
	for _, global := range []string{"orbi", cmd} {
		text := formatNotice("0.3.0", "0.3.2", global, false)
		if !strings.Contains(text, "Run: "+global+" update") || strings.Contains(text, " setup") != (global == cmd) || strings.Contains(text, "\x1b") {
			t.Fatal(text)
		}
	}
}
