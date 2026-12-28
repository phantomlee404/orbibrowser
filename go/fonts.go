package orbibrowser

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const (
	maxCatalogCompressed = 2 * 1024 * 1024
	maxCatalogJSON       = 8 * 1024 * 1024
	maxFontFileSize      = 512 * 1024 * 1024
	maxFontTotalSize     = 2 * 1024 * 1024 * 1024
	maxFontFiles         = 4096
	maxFontFaces         = 256
)

type fontFace struct {
	Index          int    `json:"index"`
	Family         string `json:"family"`
	FullName       string `json:"fullName"`
	PostScriptName string `json:"postScriptName"`
}

type fontEntry struct {
	Name      string     `json:"name"`
	SizeBytes int64      `json:"sizeBytes"`
	SHA256    string     `json:"sha256"`
	Faces     []fontFace `json:"faces"`
}

type fontSyncResult struct {
	Updated    bool
	Offline    bool
	Version    int
	Files      int
	Downloaded int
}

var (
	fontNamePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9 _.-]*$`)
	fontExtension   = regexp.MustCompile(`(?i)\.(?:ttf|otf|ttc|otc)$`)
)

func validFontFilename(name string) bool {
	if name == "" || len(name) > 255 || !fontNamePattern.MatchString(name) || !fontExtension.MatchString(name) {
		return false
	}
	dot := strings.IndexByte(name, '.')
	if dot <= 0 {
		return false
	}
	stem := strings.ToUpper(strings.TrimRight(name[:dot], " "))
	if stem == "CON" || stem == "PRN" || stem == "AUX" || stem == "NUL" {
		return false
	}
	if len(stem) == 4 && (strings.HasPrefix(stem, "COM") || strings.HasPrefix(stem, "LPT")) &&
		stem[3] >= '1' && stem[3] <= '9' {
		return false
	}
	return true
}

func validFaceName(value string) bool {
	if value == "" || len(value) > 1024 || len([]byte(value)) > 1024 || strings.TrimSpace(value) != value {
		return false
	}
	for _, r := range value {
		if r < 32 || r == 127 {
			return false
		}
	}
	return true
}

func validateFaces(faces []fontFace) error {
	if len(faces) == 0 || len(faces) > maxFontFaces {
		return errors.New("INVALID_FONT_CATALOG")
	}
	seen := map[int]bool{}
	for _, face := range faces {
		if face.Index < 0 || face.Index > 65535 || seen[face.Index] ||
			!validFaceName(face.Family) || !validFaceName(face.FullName) || !validFaceName(face.PostScriptName) {
			return errors.New("INVALID_FONT_CATALOG")
		}
		seen[face.Index] = true
	}
	return nil
}

func parseCatalog(data []byte) (int, []fontEntry, error) {
	invalid := errors.New("INVALID_FONT_CATALOG")
	if len(data) < 18 || len(data) > maxCatalogCompressed || data[0] != 0x1f || data[1] != 0x8b {
		return 0, nil, invalid
	}
	reader, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		return 0, nil, invalid
	}
	raw, readErr := io.ReadAll(io.LimitReader(reader, maxCatalogJSON+1))
	closeErr := reader.Close()
	if readErr != nil || closeErr != nil || len(raw) > maxCatalogJSON {
		return 0, nil, invalid
	}
	var envelope struct {
		Version int         `json:"version"`
		Files   []fontEntry `json:"files"`
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&envelope); err != nil {
		return 0, nil, invalid
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		return 0, nil, invalid
	}
	if envelope.Version <= 0 || len(envelope.Files) == 0 || len(envelope.Files) > maxFontFiles {
		return 0, nil, invalid
	}
	names := map[string]bool{}
	var total int64
	for _, entry := range envelope.Files {
		if !validFontFilename(entry.Name) || entry.SizeBytes < 12 || entry.SizeBytes > maxFontFileSize ||
			!validHexLower(entry.SHA256, 64) {
			return 0, nil, invalid
		}
		if err := validateFaces(entry.Faces); err != nil {
			return 0, nil, invalid
		}
		folded := strings.ToLower(entry.Name)
		if names[folded] {
			return 0, nil, invalid
		}
		names[folded] = true
		total += entry.SizeBytes
		if total > maxFontTotalSize {
			return 0, nil, invalid
		}
	}
	return envelope.Version, envelope.Files, nil
}

func validFontRoot() (string, error) {
	root := os.Getenv("ORBI_FONT_ROOT")
	if root == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		root = filepath.Join(home, ".orbibrowser", "fonts")
	}
	if !filepath.IsAbs(root) || strings.Contains(filepath.ToSlash(root)+"/", "/../") {
		return "", errors.New("INVALID_FONT_ROOT")
	}
	return root, nil
}

func ensurePrivateDirectory(directory string) error {
	if err := os.MkdirAll(directory, 0700); err != nil {
		return errors.New("INVALID_FONT_ROOT")
	}
	info, err := os.Lstat(directory)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("INVALID_FONT_ROOT")
	}
	return nil
}

func fontBaseURL() (string, bool, error) {
	raw := os.Getenv("ORBI_FONT_BASE_URL")
	explicit := raw != ""
	if raw == "" {
		raw = "https://download.orbibrowser.com"
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" ||
		(parsed.Path != "" && parsed.Path != "/") {
		return "", false, errors.New("INVALID_FONT_BASE_URL")
	}
	host := parsed.Hostname()
	loopback := host == "127.0.0.1" || host == "localhost" || host == "::1"
	local := explicit && parsed.Scheme == "http" && loopback
	if parsed.Scheme != "https" && !local {
		return "", false, errors.New("INVALID_FONT_BASE_URL")
	}
	return parsed.Scheme + "://" + parsed.Host, local, nil
}

func fontHTTPClient(local bool) *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	return &http.Client{
		Timeout:   600 * time.Second,
		Transport: transport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 4 {
				return errors.New("TOO_MANY_REDIRECTS")
			}
			loopback := req.URL.Hostname() == "127.0.0.1" || req.URL.Hostname() == "localhost"
			if req.URL.Scheme != "https" && !(local && req.URL.Scheme == "http" && loopback) {
				return errors.New("INVALID_REDIRECT")
			}
			return nil
		},
	}
}

func downloadFontFile(rawURL, destination string, maxBytes int64, local bool, timeout time.Duration, progress *downloadProgress) error {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return errors.New("FONT_DOWNLOAD_FAILED")
	}
	client := fontHTTPClient(local)
	client.Timeout = timeout
	resp, err := client.Do(req)
	if err != nil || resp.StatusCode != http.StatusOK {
		if resp != nil {
			resp.Body.Close()
		}
		return errors.New("FONT_DOWNLOAD_FAILED")
	}
	defer resp.Body.Close()
	file, err := os.OpenFile(destination, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0600)
	if err != nil {
		return errors.New("FONT_DOWNLOAD_FAILED")
	}
	written, copyErr := io.Copy(file, progress.reader(io.LimitReader(resp.Body, maxBytes+1)))
	closeErr := file.Close()
	if copyErr != nil || closeErr != nil || written > maxBytes {
		os.Remove(destination)
		return errors.New("FONT_DOWNLOAD_FAILED")
	}
	return nil
}

func digestFile(path string) (string, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	hash := sha256.New()
	if _, err := io.Copy(hash, file); err != nil {
		return "", err
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

func matchesFontFile(path string, entry fontEntry) bool {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 || info.Size() != entry.SizeBytes {
		return false
	}
	digest, err := digestFile(path)
	return err == nil && digest == entry.SHA256
}

func readLocalCatalog(path string) (int, []fontEntry, bool) {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 || info.Size() > maxCatalogCompressed {
		return 0, nil, false
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return 0, nil, false
	}
	version, files, err := parseCatalog(data)
	if err != nil {
		return 0, nil, false
	}
	return version, files, true
}

func catalogMatches(directory string, files []fontEntry) bool {
	for _, entry := range files {
		if !matchesFontFile(filepath.Join(directory, entry.Name), entry) {
			return false
		}
	}
	return true
}

func removeRegularFile(path string) error {
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("INVALID_FONT_PACK")
	}
	return os.Remove(path)
}

type fontLock struct {
	file  string
	owner string
}

func acquireFontLock(directory string, background bool) (*fontLock, error) {
	lock := &fontLock{file: filepath.Join(directory, ".sync-lock"), owner: nonce()}
	// A Go prefetch goroutine can end with the application. Give it a
	// short renewable lease, not a ten-minute wait for the next launch.
	if background {
		lock.owner = "bg:" + lock.owner
	}
	deadline := time.Now().Add(630 * time.Second)
	var last time.Time
	for {
		file, err := os.OpenFile(lock.file, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err == nil {
			_, writeErr := file.WriteString(lock.owner)
			closeErr := file.Close()
			if writeErr != nil || closeErr != nil {
				_ = os.Remove(lock.file)
				return nil, errors.New("INVALID_FONT_ROOT")
			}
			return lock, nil
		}
		if !os.IsExist(err) {
			return nil, err
		}
		if time.Now().After(deadline) {
			return nil, errors.New("FONT_SYNC_TIMEOUT")
		}
		info, statErr := os.Lstat(lock.file)
		if os.IsNotExist(statErr) {
			continue
		}
		if statErr != nil || !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
			return nil, errors.New("INVALID_FONT_ROOT")
		}
		if !info.ModTime().Equal(last) {
			last = info.ModTime()
			deadline = time.Now().Add(630 * time.Second)
		}
		age := time.Since(info.ModTime())
		abandoned := age > 10*time.Minute
		if !abandoned && age > 15*time.Second && info.Size() == 35 {
			owner, e := os.ReadFile(lock.file)
			abandoned = e == nil && bytes.HasPrefix(owner, []byte("bg:"))
		}
		if abandoned {
			current, e := os.Lstat(lock.file)
			if e == nil && os.SameFile(info, current) && info.ModTime().Equal(current.ModTime()) {
				if err := os.Remove(lock.file); err != nil && !os.IsNotExist(err) {
					return nil, err
				}
			}
			continue
		}
		if background {
			return nil, nil
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func (lock *fontLock) refresh() error {
	data, err := os.ReadFile(lock.file)
	if err != nil || string(data) != lock.owner {
		return errors.New("FONT_SYNC_TIMEOUT")
	}
	now := time.Now()
	return os.Chtimes(lock.file, now, now)
}

func (lock *fontLock) heartbeat() func() {
	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(3 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-stop:
				return
			case <-ticker.C:
				if lock.refresh() != nil {
					return
				}
			}
		}
	}()
	return func() { close(stop); <-done }
}

func (lock *fontLock) release() {
	data, err := os.ReadFile(lock.file)
	if err == nil && string(data) == lock.owner {
		_ = os.Remove(lock.file)
	}
}

func syncFonts(platform string) (fontSyncResult, error) {
	root, err := validFontRoot()
	if err != nil {
		return fontSyncResult{}, err
	}
	origin, local, err := fontBaseURL()
	if err != nil {
		return fontSyncResult{}, err
	}
	return syncPack(platform, root, origin, local, false)
}

func prefetchFonts(active string) {
	if os.Getenv("ORBI_PREFETCH_FONTS") == "0" {
		return
	}
	root, err := validFontRoot()
	if err != nil {
		return
	}
	origin, local, err := fontBaseURL()
	if err != nil {
		return
	}
	go func() {
		for _, platform := range []string{"windows", "macos", "android"} {
			if platform == active {
				continue
			}
			if _, err := os.Lstat(filepath.Join(root, fontPlatform(platform), "catalog")); os.IsNotExist(err) {
				_, _ = syncPack(platform, root, origin, local, true)
			}
		}
	}()
}

func syncPack(platform, root, origin string, local, background bool) (fontSyncResult, error) {
	if platform == "" {
		platform = defaultTargetPlatform()
	}
	if !validTargetPlatform(platform) {
		return fontSyncResult{}, errors.New("INVALID_TARGET_PLATFORM")
	}
	folder := fontPlatform(platform)
	if err := ensurePrivateDirectory(root); err != nil {
		return fontSyncResult{}, err
	}
	directory := filepath.Join(root, folder)
	if err := ensurePrivateDirectory(directory); err != nil {
		return fontSyncResult{}, err
	}
	lock, err := acquireFontLock(directory, background)
	if err != nil || lock == nil {
		return fontSyncResult{}, err
	}
	defer lock.release()

	catalogPath := filepath.Join(directory, "catalog")
	if background {
		if _, err := os.Lstat(catalogPath); !os.IsNotExist(err) {
			return fontSyncResult{}, nil
		}
		stop := lock.heartbeat()
		defer stop()
	}
	downloadPath := filepath.Join(directory, ".catalog."+nonce()+".download")
	defer os.Remove(downloadPath)
	if err := removeRegularFile(downloadPath); err != nil {
		return fontSyncResult{}, err
	}
	var fetchedBytes []byte
	var fetchedVersion int
	var fetchedFiles []fontEntry
	fetchErr := downloadFontFile(origin+"/fonts/"+folder+"/catalog", downloadPath,
		maxCatalogCompressed, local, 30*time.Second, nil)
	if fetchErr == nil {
		fetchedBytes, fetchErr = os.ReadFile(downloadPath)
	}
	if fetchErr == nil {
		fetchedVersion, fetchedFiles, fetchErr = parseCatalog(fetchedBytes)
		if fetchErr != nil {
			return fontSyncResult{}, errors.New("INVALID_FONT_CATALOG")
		}
	} else {
		_ = os.Remove(downloadPath)
		if oldVersion, oldFiles, ok := readLocalCatalog(catalogPath); ok &&
			catalogMatches(directory, oldFiles) {
			return fontSyncResult{Updated: false, Offline: true, Version: oldVersion, Files: len(oldFiles)}, nil
		}
		return fontSyncResult{}, errors.New("FONT_CATALOG_UNAVAILABLE")
	}
	_ = os.Remove(downloadPath)
	previousBytes, previousErr := os.ReadFile(catalogPath)
	var oldVersion int
	var oldFiles []fontEntry
	oldOK := false
	if previousErr == nil {
		if v, f, ok := readLocalCatalog(catalogPath); ok {
			oldVersion, oldFiles, oldOK = v, f, true
			_ = oldVersion
		}
	}
	type pendingFile struct {
		entry             fontEntry
		target, temp, old string
	}
	var missing []fontEntry
	var total int64
	for _, entry := range fetchedFiles {
		if !matchesFontFile(filepath.Join(directory, entry.Name), entry) {
			missing = append(missing, entry)
			total += entry.SizeBytes
		}
	}
	label := map[string]string{"macos": "macOS", "android": "Android", "windows": "Windows"}[platform] + " fonts"
	var progress *downloadProgress
	if total > 0 && !background {
		progress = newProgress(label, total)
		defer progress.closeLine()
	}
	var pending []pendingFile
	for _, entry := range missing {
		if err := lock.refresh(); err != nil {
			return fontSyncResult{}, err
		}
		target := filepath.Join(directory, entry.Name)
		temp := target + ".new"
		if err := removeRegularFile(temp); err != nil {
			return fontSyncResult{}, err
		}
		url := origin + "/fonts/" + folder + "/objects/" + entry.SHA256
		if err := downloadFontFile(url, temp, entry.SizeBytes, local, 120*time.Second, progress); err != nil {
			_ = os.Remove(temp)
			return fontSyncResult{}, err
		}
		info, err := os.Lstat(temp)
		if err != nil || !info.Mode().IsRegular() || info.Size() != entry.SizeBytes {
			_ = os.Remove(temp)
			return fontSyncResult{}, errors.New("INVALID_FONT_FILE")
		}
		digest, err := digestFile(temp)
		if err != nil || digest != entry.SHA256 {
			_ = os.Remove(temp)
			return fontSyncResult{}, errors.New("INVALID_FONT_FILE")
		}
		pending = append(pending, pendingFile{entry, target, temp, target + ".old"})
	}
	if err := lock.refresh(); err != nil {
		return fontSyncResult{}, err
	}
	if progress != nil {
		stage("Installing verified " + label)
	}
	for _, item := range pending {
		if err := removeRegularFile(item.old); err != nil {
			return fontSyncResult{}, err
		}
		if existing, err := os.Lstat(item.target); err == nil {
			if !existing.Mode().IsRegular() || existing.Mode()&os.ModeSymlink != 0 {
				return fontSyncResult{}, errors.New("INVALID_FONT_PACK")
			}
			if err = os.Rename(item.target, item.old); err != nil {
				return fontSyncResult{}, err
			}
		} else if !os.IsNotExist(err) {
			return fontSyncResult{}, err
		}
		if err := os.Rename(item.temp, item.target); err != nil {
			return fontSyncResult{}, err
		}
	}
	sameCatalog := previousErr == nil && bytes.Equal(previousBytes, fetchedBytes)
	if !sameCatalog {
		tempCatalog := filepath.Join(directory, ".catalog."+nonce()+".tmp")
		file, err := os.OpenFile(tempCatalog, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err == nil {
			_, err = file.Write(fetchedBytes)
			closeErr := file.Close()
			if err == nil {
				err = closeErr
			}
		}
		if err != nil {
			_ = os.Remove(tempCatalog)
			return fontSyncResult{}, err
		}
		if err := os.Rename(tempCatalog, catalogPath); err != nil {
			_ = os.Remove(tempCatalog)
			return fontSyncResult{}, err
		}
	}
	for _, item := range pending {
		_ = removeRegularFile(item.old)
	}
	if oldOK {
		current := map[string]bool{}
		for _, entry := range fetchedFiles {
			current[strings.ToLower(entry.Name)] = true
		}
		for _, entry := range oldFiles {
			if current[strings.ToLower(entry.Name)] {
				continue
			}
			path := filepath.Join(directory, entry.Name)
			if err := removeRegularFile(path); err != nil {
				return fontSyncResult{}, err
			}
			_ = removeRegularFile(path + ".new")
			_ = removeRegularFile(path + ".old")
		}
	}
	if progress != nil {
		stage(label + " ready")
	}
	return fontSyncResult{
		Updated: len(pending) > 0 || !sameCatalog, Offline: false,
		Version: fetchedVersion, Files: len(fetchedFiles), Downloaded: len(pending),
	}, nil
}
