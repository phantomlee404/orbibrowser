// Package orbibrowser starts managed OrbiBrowser processes for local CDP clients.
package orbibrowser

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
)

// Options selects the lifecycle. An empty profile creates a temporary browser.
// Detached requires a named profile. Headless is the default.
type Options struct {
	Profile        string
	Detached       bool
	Headed         bool
	Platform       string
	BrowserVersion string
	ReleaseChannel string
}

// Instance exposes the local browser endpoint. Close is safe to call repeatedly.
type Instance struct {
	PID        int    `json:"pid"`
	Port       int    `json:"port"`
	CDPURL     string `json:"cdpUrl"`
	WSEndpoint string `json:"wsEndpoint"`
	stop       func() error
	mu         sync.Mutex
}

func (b *Instance) Close() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.stop == nil {
		return nil
	}
	if err := b.stop(); err != nil {
		return err
	}
	b.stop = nil
	return nil
}

func nonce() string {
	var buf [16]byte
	if _, err := rand.Read(buf[:]); err != nil {
		panic("orbibrowser: operating system randomness unavailable")
	}
	return hex.EncodeToString(buf[:])
}

func privateDir(dir string, create bool) error {
	if create {
		if err := os.MkdirAll(dir, 0700); err != nil {
			return err
		}
	}
	st, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if !st.IsDir() || !private(st) {
		return errors.New("INVALID_PROFILE_DIRECTORY")
	}
	return nil
}

func profileRoot(create bool) (string, error) {
	root, configured := os.LookupEnv("ORBI_PROFILE_ROOT")
	if !configured {
		base := os.Getenv("LOCALAPPDATA")
		if runtime.GOOS != "windows" {
			home, err := os.UserHomeDir()
			if err != nil {
				return "", err
			}
			base = filepath.Join(home, "Library", "Application Support")
			if runtime.GOOS != "darwin" {
				base = filepath.Join(home, ".local", "share")
			}
		}
		root = filepath.Join(base, "OrbiBrowser", "Profiles")
	}
	if !filepath.IsAbs(root) || strings.Contains(filepath.ToSlash(root)+"/", "/../") {
		return "", errors.New("INVALID_PROFILE_ROOT")
	}
	return root, privateDir(root, create)
}

func profilePath(name string, create bool) (string, error) {
	name = norm.NFC.String(name)
	if !utf8.ValidString(name) || name == "" || len(name) > 128 || name == "." || name == ".." || strings.TrimSpace(name) != name ||
		strings.ContainsAny(name, `/\`) || strings.IndexFunc(name, func(r rune) bool { return r < 32 || r == 127 }) >= 0 {
		return "", errors.New("INVALID_PROFILE_NAME")
	}
	root, err := profileRoot(create)
	if err != nil {
		return "", err
	}
	dir := filepath.Join(root, fmt.Sprintf("%x", sha256.Sum256([]byte(name))))
	return dir, privateDir(dir, create)
}

// Launch uses the default temporary, headless lifecycle unless options are supplied.
func Launch(opts ...Options) (*Instance, error) {
	if len(opts) > 1 {
		return nil, errors.New("INVALID_OPTIONS")
	}
	var o Options
	if len(opts) == 1 {
		o = opts[0]
	}
	return LaunchContext(context.Background(), o)
}

// LaunchContext bounds startup only. After launch the caller owns the instance.
func LaunchContext(parent context.Context, o Options) (*Instance, error) {
	if o.Detached && o.Profile == "" {
		return nil, errors.New("INVALID_LIFECYCLE")
	}
	if err := parent.Err(); err != nil {
		return nil, err
	}
	auth, err := license()
	if err != nil {
		return nil, err
	}
	var dir string
	temporary := o.Profile == ""
	if temporary {
		dir, err = os.MkdirTemp("", "orbibrowser-go-")
	} else {
		dir, err = profilePath(o.Profile, true)
	}
	if err != nil {
		return nil, err
	}
	success := false
	defer func() {
		if !success && temporary {
			os.Remove(dir) // Empty only, including failures before publication.
		}
	}()
	explicitPlatform := o.Platform
	selection, err := prepareRuntime(o, dir, temporary)
	if err != nil {
		return nil, err
	}
	if err := parent.Err(); err != nil {
		return nil, err
	}
	// Apply the browser handshake deadline after potentially lengthy downloads.
	ctx, cancel := context.WithTimeout(parent, 60*time.Second)
	defer cancel()
	id, secret := nonce(), nonce()
	listener, err := listen(id)
	if err != nil {
		return nil, err
	}
	defer listener.Close()
	stopListening := context.AfterFunc(ctx, func() { listener.Close() })
	defer stopListening()
	exe := selection.executable
	original, err := os.Lstat(dir)
	if err != nil {
		return nil, err
	}
	handle := "--orbi-launch-handle=sdk"
	if auth != nil {
		handle += "-auth"
	}
	args := []string{handle, "--remote-debugging-pipe", "--user-data-dir=" + dir,
		"--no-first-run", "--no-default-browser-check", "--disable-background-networking",
		"--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows",
		"--disable-renderer-backgrounding", "--disable-default-apps", "--disable-sync",
		"--metrics-recording-only", "--disable-stack-profiler", "--disable-features=CalculateNativeWinOcclusion"}
	if !o.Headed {
		args = append(args, "--headless")
	}
	cmd := exec.Command(exe, args...)
	for _, entry := range os.Environ() {
		name, _, _ := strings.Cut(entry, "=")
		switch strings.ToUpper(name) {
		case "ORBI_LICENSE_KEY", "ORBI_SDK_CHANNEL", "IS_ORBIBROWSER_PARENT_PROCESS_TO_START":
			continue
		}
		cmd.Env = append(cmd.Env, entry)
	}
	cmd.Env = append(cmd.Env, "IS_ORBIBROWSER_PARENT_PROCESS_TO_START=true", fmt.Sprintf("ORBI_SDK_CHANNEL=%s%s%d", id, secret, os.Getpid()))
	writer, output, err := start(cmd, o.Detached)
	if err != nil {
		return nil, err
	}
	done := make(chan struct{})
	go func() {
		cmd.Wait()
		if output != nil {
			output.Close()
		}
		listener.Close()
		close(done)
	}()
	var marker os.FileInfo
	closeOwned := func() error {
		if writer != nil {
			writer.Close()
		}
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			cmd.Process.Kill()
			<-done
		}
		if !temporary || marker == nil {
			return nil
		}
		return cleanup(dir, original, marker)
	}
	defer func() {
		if !success {
			cmd.Process.Kill()
			closeOwned()
		}
	}()
	conn, err := listener.Accept()
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, errors.New("BROWSER_DISCONNECTED")
	}
	listener.Close()
	stableOptions := object{}
	if explicitPlatform != "" {
		stableOptions["platform"] = explicitPlatform
	}
	err = exchange(ctx, conn, secret, cmd.Process.Pid, dir, o, auth, stableOptions)
	conn.Close()
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, err
	}
	if temporary {
		marker, err = os.Lstat(filepath.Join(dir, ".orbi-ephemeral"))
		if err != nil || !marker.Mode().IsRegular() || marker.Size() != 0 {
			return nil, errors.New("INVALID_PROFILE_DIRECTORY")
		}
	}
	instance, err := ready(ctx, dir, cmd.Process.Pid, done)
	if err != nil {
		return nil, err
	}
	instance.stop = closeOwned
	if o.Detached {
		if err = verifyRecord(dir, instance); err != nil {
			return nil, err
		}
		instance.stop = func() error {
			select {
			case <-done:
				return nil
			default:
			}
			if err := control(context.Background(), instance, true); err != nil {
				return err
			}
			select {
			case <-done:
				return nil
			case <-time.After(10 * time.Second):
				return errors.New("CDP_CLOSE_TIMEOUT")
			}
		}
	}
	success = true
	prefetchFonts(selection.platform)
	return instance, nil
}

// Rename and recheck ownership before recursive deletion. Never clean profiles
// that were not created by this invocation or whose marker has been replaced.
func cleanup(dir string, original, marker os.FileInfo) error {
	same := func(path string) bool {
		d, _ := os.Lstat(path)
		m, _ := os.Lstat(filepath.Join(path, ".orbi-ephemeral"))
		return os.SameFile(original, d) && os.SameFile(marker, m) && m.Mode().IsRegular() && m.Size() == 0
	}
	if !same(dir) {
		return errors.New("CLEANUP_FAILED")
	}
	tomb := filepath.Join(filepath.Dir(dir), "orbibrowser-clean-"+nonce())
	if err := os.Rename(dir, tomb); err != nil {
		return err
	}
	if !same(tomb) {
		return errors.New("CLEANUP_FAILED")
	}
	return os.RemoveAll(tomb)
}

// The browser observes EOF on the private debugging pipe if the Go host exits.
func start(cmd *exec.Cmd, detached bool) (*os.File, *os.File, error) {
	var reader, writer, input, output *os.File
	var err error
	if !detached {
		reader, writer, err = os.Pipe()
		if err != nil {
			return nil, nil, err
		}
		defer reader.Close()
		input, output, err = os.Pipe()
		if err != nil {
			writer.Close()
			return nil, nil, err
		}
		defer output.Close()
	}
	err = inherit(cmd, reader, output)
	cmd.Args = append(cmd.Args, "about:blank")
	if err == nil {
		err = cmd.Start()
	}
	if err != nil {
		if writer != nil {
			writer.Close()
			input.Close()
		}
		return nil, nil, err
	}
	if input != nil {
		go io.Copy(io.Discard, input)
	}
	return writer, input, nil
}
