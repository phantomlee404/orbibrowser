package orbibrowser

import (
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"time"
)

//go:embed core.json
var coreManifest []byte

type corePin struct {
	Bytes  int64
	SHA256 string
}
type coreRelease struct {
	Protocol int
	Version  string
	Targets  map[string]corePin
}

func pinnedCore() (coreRelease, error) {
	var release coreRelease
	if json.Unmarshal(coreManifest, &release) != nil || release.Protocol != 1 || !regexp.MustCompile("^[0-9]+[.][0-9]+[.][0-9]+$").MatchString(release.Version) {
		return release, errors.New("INVALID_CORE_MANIFEST")
	}
	return release, nil
}

func installCore(ctx context.Context, release coreRelease) (string, error) {
	host, err := releaseHost()
	if err != nil {
		return "", err
	}
	pin, ok := release.Targets[host]
	if !ok {
		return "", errors.New("CORE_NOT_INSTALLED")
	}
	if pin.Bytes < 1 || pin.Bytes > 128<<20 || !regexp.MustCompile("^[a-f0-9]{64}$").MatchString(pin.SHA256) {
		return "", errors.New("INVALID_CORE_MANIFEST")
	}
	origin, ok := os.LookupEnv("ORBI_CORE_BASE_URL")
	if !ok {
		origin = "https://download.orbibrowser.com"
	}
	if origin != "https://download.orbibrowser.com" && !regexp.MustCompile("^http://127[.]0[.]0[.]1:[1-9][0-9]{0,4}$").MatchString(origin) {
		return "", errors.New("INVALID_CORE_ORIGIN")
	}
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) {
		return "", errors.New("INVALID_CORE_CACHE")
	}
	target := binaryPath()
	if target == "" {
		return "", errors.New("INVALID_CORE_CACHE")
	}
	dir := filepath.Dir(target)
	if privateDir(dir, true) != nil {
		return "", errors.New("INVALID_CORE_CACHE")
	}
	name := "orbi-core-" + host
	if runtime.GOOS == "windows" {
		name += ".exe"
	}

	guard, err := acquireGuard(filepath.Join(dir, ".guard"), "Core", false, false, true)
	if err != nil {
		return "", err
	}
	defer guard.release()
	if st, e := os.Lstat(target); e == nil {
		if !st.Mode().IsRegular() {
			return "", errors.New("INVALID_CORE_CACHE")
		}
		receipt, receiptErr := readSmall(filepath.Join(dir, "orbi.sha256"), 64)
		if st.Size() == pin.Bytes || receiptErr == nil && st.Size() <= 128<<20 {
			if hash, err := digestFile(target); err == nil && (hash == pin.SHA256 || receiptErr == nil && hash == string(receipt)) {
				if runtime.GOOS != "windows" && st.Mode()&0100 == 0 {
					return target, os.Chmod(target, 0700)
				}
				return target, nil
			}
		}
		if receiptErr == nil {
			return "", errors.New("CORE_INTEGRITY_FAILED")
		}
	} else if !os.IsNotExist(e) {
		return "", e
	}
	progress := newProgress("Core", pin.Bytes, guard, false)
	defer progress.closeLine()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, origin+"/core/"+release.Version+"/"+name, nil)
	if err != nil {
		return "", errors.New("INVALID_CORE_ORIGIN")
	}
	client := http.Client{Timeout: 90 * time.Second, CheckRedirect: noReleaseRedirect, Transport: &http.Transport{DisableKeepAlives: true}}
	res, err := client.Do(req)
	if err != nil {
		return "", errors.New("CORE_DOWNLOAD_FAILED")
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return "", errors.New("CORE_DOWNLOAD_FAILED")
	}
	file, err := os.CreateTemp(dir, "*.part")
	if err != nil {
		return "", err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	digest := sha256.New()
	n, err := io.Copy(io.MultiWriter(digest, file, progress), io.LimitReader(res.Body, pin.Bytes+1))
	if err != nil || n != pin.Bytes || fmt.Sprintf("%x", digest.Sum(nil)) != pin.SHA256 {
		return "", errors.New("CORE_INTEGRITY_FAILED")
	}
	if file.Sync() != nil || file.Chmod(0700) != nil || file.Close() != nil {
		return "", errors.New("INVALID_CORE_CACHE")
	}
	if err := os.Rename(file.Name(), target); err != nil {
		return "", err
	}
	notice(release.Version, "")
	return target, nil
}
