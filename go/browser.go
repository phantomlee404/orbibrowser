// Package orbibrowser starts managed OrbiBrowser processes for local CDP clients.
package orbibrowser

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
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
	CoreURL        string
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

func launchTimeout(translated bool) time.Duration {
	if translated {
		// Core allows 120 s for translation, then 15 s for the handshake.
		// Leave room for cleanup without extending individual grant requests.
		return 150 * time.Second
	}
	return 60 * time.Second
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
	if o.CoreURL != "" {
		if _, _, e := serverAddress(o.CoreURL); e != nil {
			return nil, e
		}
		if o.BrowserVersion != "" || o.ReleaseChannel != "" {
			return nil, errors.New("SERVER_MANAGED_RESOURCE")
		}
		if o.Platform != "" && !validTargetPlatform(o.Platform) {
			return nil, errors.New("INVALID_TARGET_PLATFORM")
		}
		ctx, cancel := context.WithTimeout(parent, 150*time.Second)
		defer cancel()
		return coreLaunch(ctx, o, runtimeSelection{}, "", auth)
	}
	if _, err = useCore(); err != nil {
		return nil, err
	}
	var dir string
	if o.Profile != "" {
		dir, err = profilePath(o.Profile, true)
		if err != nil {
			return nil, err
		}
	}
	selection, err := prepareWith(parent, o, dir, o.Profile == "")
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(parent, launchTimeout(runningTranslated()))
	defer cancel()
	return coreLaunch(ctx, o, selection, dir, auth)
}
