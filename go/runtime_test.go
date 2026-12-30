package orbibrowser

import (
	"archive/zip"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func testCatalog(t *testing.T, version int, files []fontEntry) []byte {
	t.Helper()
	data, err := json.Marshal(struct {
		Version int         `json:"version"`
		Files   []fontEntry `json:"files"`
	}{version, files})
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	writer := gzip.NewWriter(&out)
	if _, err = writer.Write(data); err != nil {
		t.Fatal(err)
	}
	if err = writer.Close(); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func testEntry(name string, data []byte) fontEntry {
	sum := sha256.Sum256(data)
	return fontEntry{Name: name, SizeBytes: int64(len(data)), SHA256: hex.EncodeToString(sum[:]),
		Faces: []fontFace{{Index: 0, Family: name, FullName: name + " Regular", PostScriptName: strings.ReplaceAll(name, ".", "")}}}
}

func TestFontSyncAndEnvironment(t *testing.T) {
	root := t.TempDir()
	alpha1 := []byte("alpha-font-v1")
	beta1 := []byte("beta-font-v11")
	alpha2 := []byte("alpha-font-v2")
	gamma1 := []byte("gamma-font-v1")
	objects := map[string][]byte{}
	for _, data := range [][]byte{alpha1, beta1, alpha2, gamma1} {
		sum := sha256.Sum256(data)
		objects[hex.EncodeToString(sum[:])] = data
	}
	version := 1
	entries := map[int][]fontEntry{
		1: {testEntry("alpha.ttf", alpha1), testEntry("beta.ttf", beta1)},
		2: {testEntry("alpha.ttf", alpha2), testEntry("gamma.ttf", gamma1)},
	}
	var mu sync.Mutex
	calls := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		calls++
		if r.URL.Path == "/fonts/windows/catalog" {
			w.Write(testCatalog(t, version, entries[version]))
			return
		}
		const prefix = "/fonts/windows/objects/"
		if strings.HasPrefix(r.URL.Path, prefix) {
			if data, ok := objects[strings.TrimPrefix(r.URL.Path, prefix)]; ok {
				w.Write(data)
				return
			}
		}
		http.NotFound(w, r)
	}))
	defer server.Close()
	t.Setenv("ORBI_FONT_ROOT", root)
	t.Setenv("ORBI_FONT_BASE_URL", server.URL)

	first, err := syncFonts("windows")
	if err != nil || !first.Updated || first.Downloaded != 2 || first.Version != 1 {
		t.Fatalf("first sync: %+v %v", first, err)
	}
	second, err := syncFonts("windows")
	if err != nil || second.Updated || second.Downloaded != 0 {
		t.Fatalf("second sync: %+v %v", second, err)
	}
	if data, _ := os.ReadFile(filepath.Join(root, "windows", "alpha.ttf")); !bytes.Equal(data, alpha1) {
		t.Fatal("alpha content changed")
	}
	if err = os.WriteFile(filepath.Join(root, "windows", "alpha.ttf"), []byte("damaged-local!"), 0600); err != nil {
		t.Fatal(err)
	}
	repaired, err := syncFonts("windows")
	if err != nil || repaired.Downloaded != 1 {
		t.Fatalf("repair: %+v %v", repaired, err)
	}
	version = 2
	changed, err := syncFonts("windows")
	if err != nil || !changed.Updated || changed.Downloaded != 2 || changed.Version != 2 {
		t.Fatalf("update: %+v %v", changed, err)
	}
	if data, _ := os.ReadFile(filepath.Join(root, "windows", "alpha.ttf")); !bytes.Equal(data, alpha2) {
		t.Fatal("alpha was not replaced")
	}
	if _, err = os.ReadFile(filepath.Join(root, "windows", "beta.ttf")); !os.IsNotExist(err) {
		t.Fatal("removed font survived update", err)
	}
	t.Setenv("ORBI_FONT_BASE_URL", "http://127.0.0.1:1")
	offline, err := syncFonts("windows")
	if err != nil || !offline.Offline || offline.Version != 2 {
		t.Fatalf("offline: %+v %v", offline, err)
	}
	if err = os.WriteFile(filepath.Join(root, "windows", "alpha.ttf"), []byte("broken-offline!"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = syncFonts("windows"); err == nil || err.Error() != "FONT_CATALOG_UNAVAILABLE" {
		t.Fatal("expected unavailable pack", err)
	}

	environmentDir := filepath.Join(t.TempDir(), "profile")
	if _, err = writeEnvironment(environmentDir, Environment{Version: 1, TargetPlatform: "windows", KernelVersion: "159.0.8154.112.1"}); err != nil {
		t.Fatal(err)
	}
	environment, err := readEnvironment(environmentDir)
	if err != nil || environment == nil || environment.KernelVersion != "159.0.8154.112.1" {
		t.Fatal("environment mismatch", environment, err)
	}
	if _, err = writeEnvironment(environmentDir, Environment{Version: 1, TargetPlatform: "linux", KernelVersion: "159.0.8154.112.1"}); err == nil {
		t.Fatal("accepted invalid platform")
	}

	exe := filepath.Join(t.TempDir(), "fake-browser")
	if err = os.WriteFile(exe, []byte("#!/bin/sh\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ORBI_EXECUTABLE_PATH", exe)
	t.Setenv("ORBI_FONT_BASE_URL", "http://127.0.0.1:1")
	if err = os.WriteFile(filepath.Join(root, "windows", "alpha.ttf"), alpha2, 0600); err != nil {
		t.Fatal(err)
	}
	selection, err := prepareRuntime(Options{Profile: "work"}, environmentDir, false)
	if err != nil || selection.executable != exe || selection.platform != "windows" {
		t.Fatal("runtime preflight failed", selection, err)
	}
	_, err = prepareRuntime(Options{Profile: "work", BrowserVersion: "160"}, environmentDir, false)
	if err == nil || !strings.Contains(err.Error(), "ENV_KERNEL_MISMATCH: environment kernel 159.0.8154.112.1") ||
		!strings.Contains(err.Error(), "requested kernel") || !strings.Contains(err.Error(), "Use a new profile") {
		t.Fatal("expected version mismatch", err)
	}
}

func TestInstallKernelAndRetention(t *testing.T) {
	host, err := releaseHost()
	if err != nil {
		t.Skip(err)
	}
	executable := "orbibrowser.exe"
	if strings.HasPrefix(host, "darwin-") {
		executable = "OrbiBrowser.app/Contents/MacOS/OrbiBrowser"
	} else if strings.HasPrefix(host, "linux-") {
		executable = "orbibrowser"
	}
	var archive bytes.Buffer
	writer := zip.NewWriter(&archive)
	header := &zip.FileHeader{Name: executable, Method: zip.Deflate}
	header.SetMode(0755)
	entry, err := writer.CreateHeader(header)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = entry.Write([]byte("fixture-binary")); err != nil {
		t.Fatal(err)
	}
	if err = writer.Close(); err != nil {
		t.Fatal(err)
	}
	archiveBytes := archive.Bytes()
	archiveSum := sha256.Sum256(archiveBytes)
	execSum := sha256.Sum256([]byte("fixture-binary"))
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(archiveBytes)
	}))
	defer server.Close()
	version := func(major, revision int) string { return fmt.Sprintf("%d.0.7977.82.%d", major, revision) }
	item := func(v string) map[string]any {
		return map[string]any{"host": host, "channel": "stable", "version": v,
			"url": server.URL + "/kernel.zip", "bytes": len(archiveBytes),
			"sha256": hex.EncodeToString(archiveSum[:]), "executable": executable,
			"executableSha256": hex.EncodeToString(execSum[:])}
	}
	manifestPath := filepath.Join(t.TempDir(), "releases.json")
	manifest, _ := json.Marshal(map[string]any{"version": 1, "releases": []any{
		item(version(160, 1)), item(version(159, 3)), item(version(159, 2)), item(version(159, 1)),
	}})
	if err = os.WriteFile(manifestPath, manifest, 0600); err != nil {
		t.Fatal(err)
	}
	cache := filepath.Join(t.TempDir(), "cache")
	t.Setenv("ORBI_CACHE_ROOT", cache)
	t.Setenv("ORBI_RELEASE_MANIFEST", manifestPath)
	for _, revision := range []int{1, 2, 3} {
		if _, err = InstallKernel(KernelOptions{BrowserVersion: version(159, revision)}); err != nil {
			t.Fatal(err)
		}
	}
	kernels := filepath.Join(cache, "kernels")
	dirs, err := os.ReadDir(kernels)
	if err != nil || len(dirs) != 2 {
		t.Fatalf("expected two retained kernels, got %v %v", dirs, err)
	}
	joined := ""
	for _, dir := range dirs {
		joined += dir.Name() + "\n"
	}
	if !strings.Contains(joined, version(159, 3)) || !strings.Contains(joined, version(159, 2)) {
		t.Fatal("wrong retained patches", joined)
	}
	exe, err := InstallKernel(KernelOptions{BrowserVersion: "160"})
	if err != nil || !strings.Contains(exe, version(160, 1)) {
		t.Fatal("failed to install 160", exe, err)
	}
	dirs, _ = os.ReadDir(kernels)
	if len(dirs) != 3 {
		t.Fatalf("expected 160 plus two 159 patches, got %d", len(dirs))
	}
	if _, err = InstallKernel(KernelOptions{BrowserVersion: "161"}); err == nil || err.Error() != "KERNEL_NOT_PUBLISHED" {
		t.Fatal("expected missing release", err)
	}
}

func TestCacheGuardReadersAndWriter(t *testing.T) {
	path := filepath.Join(t.TempDir(), ".sync.guard")
	get := func(shared bool) *cacheGuard {
		lock, err := acquireGuard(path, "fixture", shared, true, false)
		if err != nil {
			t.Fatal(err)
		}
		return lock
	}
	a, b := get(true), get(true)
	if a == nil || b == nil || get(false) != nil {
		t.Fatal("expected concurrent readers and no writer")
	}
	a.release()
	if get(false) != nil {
		t.Fatal("lost second reader")
	}
	b.release()
	writer := get(false)
	if writer == nil || get(false) != nil || get(true) != nil {
		t.Fatal("expected exclusive writer")
	}
	writer.publish(51)
	writer.release()
	next := get(false)
	if next == nil {
		t.Fatal("could not take over released guard")
	}
	next.release()
}

func TestCacheGuardOwnerExit(t *testing.T) {
	const key = "ORBI_TEST_GUARD_PATH"
	if path := os.Getenv(key); path != "" {
		lock, err := acquireGuard(path, "fixture", false, true, false)
		if err != nil || lock == nil {
			t.Fatal("could not take fixture lock", err)
		}
		lock.publish(51)
		os.Exit(23) // Do not release or reset progress.
	}
	path := filepath.Join(t.TempDir(), ".sync.guard")
	cmd := exec.Command(os.Args[0], "-test.run=^TestCacheGuardOwnerExit$")
	cmd.Env = append(os.Environ(), key+"="+path)
	if err := cmd.Run(); err == nil || cmd.ProcessState == nil || cmd.ProcessState.ExitCode() != 23 {
		t.Fatal("unexpected guard helper exit", err)
	}
	lock, err := acquireGuard(path, "fixture", false, true, false)
	if err != nil || lock == nil {
		t.Fatal("writer blocked after owner exit", err)
	}
	defer lock.release()
	var data [1]byte
	if _, err := lock.file.ReadAt(data[:], 1); err != nil || data[0] != 0 {
		t.Fatal("stale progress after takeover", err)
	}
}

func TestPrefetchOtherPlatforms(t *testing.T) {
	root := t.TempDir()
	data := []byte("fixture-font-01")
	entry := testEntry("sample.ttf", data)
	catalog := testCatalog(t, 1, []fontEntry{entry})
	requests := make(chan string, 12)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests <- r.URL.Path
		if strings.HasSuffix(r.URL.Path, "/catalog") {
			w.Write(catalog)
		} else {
			w.Write(data)
		}
	}))
	defer server.Close()
	t.Setenv("ORBI_FONT_ROOT", root)
	t.Setenv("ORBI_FONT_BASE_URL", server.URL)
	t.Setenv("ORBI_PREFETCH_FONTS", "1")
	prefetchFonts("android")
	deadline := time.Now().Add(5 * time.Second)
	for _, folder := range []string{"windows", "mac"} {
		dir := filepath.Join(root, folder)
		for {
			_, e := os.Stat(filepath.Join(dir, "catalog"))
			if e == nil && matchesFontFile(filepath.Join(dir, entry.Name), entry) {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("incomplete prefetch", folder)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	if len(requests) != 4 {
		t.Fatal("unexpected requests", len(requests))
	}
	for len(requests) > 0 {
		if strings.Contains(<-requests, "android") {
			t.Fatal("active platform prefetched")
		}
	}
}
