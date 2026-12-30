package orbibrowser

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"unicode/utf8"
)

const SDKVersion = "0.2.0"

func binaryPath() string {
	if runtime.GOOS == "windows" {
		if p := os.Getenv("LOCALAPPDATA"); filepath.IsAbs(p) {
			return filepath.Join(p, "OrbiBrowser", "bin", "orbi.exe")
		}
		return ""
	}
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) {
		return ""
	}
	return filepath.Join(home, ".orbibrowser", "bin", "orbi")
}

var semver = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+$`)

func notice(version, latest string) {
	if !semver.MatchString(version) || (latest != "" && !semver.MatchString(latest)) {
		return
	}
	cmd := "~/.orbibrowser/bin/orbi"
	if runtime.GOOS == "windows" {
		cmd = `& "$env:LOCALAPPDATA\OrbiBrowser\bin\orbi.exe"`
	}
	if p, e := exec.LookPath("orbi"); e == nil {
		a, e1 := os.Stat(p)
		b, e2 := os.Stat(binaryPath())
		if e1 == nil && e2 == nil && os.SameFile(a, b) {
			cmd = "orbi"
		}
	}
	st, err := os.Stderr.Stat()
	tty := err == nil && st.Mode()&os.ModeCharDevice != 0 && os.Getenv("TERM") != "dumb"
	fmt.Fprint(os.Stderr, formatNotice(version, latest, cmd, tty))
}
func formatNotice(version, latest, cmd string, tty bool) string {
	var out strings.Builder
	paint := func(c int, s string) string {
		if tty {
			return fmt.Sprintf("\x1b[1;%dm%s\x1b[0m", c, s)
		}
		return s
	}
	type row struct {
		color int
		text  string
	}
	var lines []row
	if latest == "" {
		fmt.Fprintln(&out, paint(92, "✓ Orbi "+version+" installed successfully."))
	} else {
		lines = append(lines, row{93, "Orbi update available: " + version + " → " + latest}, row{96, "Run: " + cmd + " update"})
	}
	if cmd != "orbi" {
		lines = append(lines, row{93, "💡 Enable the global 'orbi' command"}, row{96, cmd + " setup"})
	}
	if !tty || len(lines) == 0 {
		for _, r := range lines {
			fmt.Fprintln(&out, r.text)
		}
		return out.String()
	}
	width := 50
	cells := func(s string) int { return utf8.RuneCountInString(s) + strings.Count(s, "💡") }
	for _, r := range lines {
		width = max(width, 4+cells(r.text))
	}
	if out.Len() > 0 {
		out.WriteByte('\n')
	}
	fmt.Fprintln(&out, paint(96, "╭"+strings.Repeat("─", width)+"╮"))
	for _, r := range lines {
		if strings.HasSuffix(r.text, " setup") {
			fmt.Fprintln(&out, paint(96, "│"+strings.Repeat(" ", width)+"│"))
		}
		fmt.Fprintln(&out, paint(96, "│  ")+paint(r.color, r.text)+paint(96, strings.Repeat(" ", width-2-cells(r.text))+"│"))
	}
	fmt.Fprintln(&out, paint(96, "╰"+strings.Repeat("─", width)+"╯"))
	return out.String()
}
