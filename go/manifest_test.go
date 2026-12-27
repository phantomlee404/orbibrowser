package orbibrowser

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func exampleRelease(host, version string) releaseItem {
	return releaseItem{
		Host: host, Channel: "stable", Version: version,
		URL:   releaseBase + version + "/OrbiBrowser-" + archiveLabels[host] + ".zip",
		Bytes: 16, SHA256: strings.Repeat("a", 64),
		Executable: "Browser", ExecutableSHA256: strings.Repeat("b", 64),
	}
}

func exampleManifest(t *testing.T, items ...releaseItem) []byte {
	t.Helper()
	data, err := json.Marshal(object{"version": 1, "releases": items})
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestReleaseHostsAndNumericSelection(t *testing.T) {
	for host, label := range map[string]string{"darwin-arm64": "mac-arm64", "darwin-x64": "mac-x64", "linux-x64": "linux-x64", "linux-arm64": "linux-arm64", "win32-x64": "win-x64"} {
		t.Run(host, func(t *testing.T) {
			old := exampleRelease(host, "159.0.8154.112.2")
			preview := exampleRelease(host, "162.0.1.2.3")
			preview.Channel = "preview"
			other := "win32-x64"
			if other == host {
				other = "linux-x64"
			}
			data := exampleManifest(t, old, preview, exampleRelease(other, "165.1.1.1.1"),
				exampleRelease(host, "159.0.8154.112.10"), exampleRelease(host, "160.1.9.9.9"), exampleRelease(host, "159.0.8154.112.9"))
			items, err := parseReleases(data, false)
			if err != nil || items[0].URL != "https://download.orbibrowser.com/kernels/159.0.8154.112.2/OrbiBrowser-"+label+".zip" {
				t.Fatal("bad archive mapping", err)
			}
			for _, tc := range []struct{ channel, requested, want string }{
				{"stable", "", "160.1.9.9.9"}, {"stable", "159", "159.0.8154.112.10"},
				{"stable", old.Version, old.Version}, {"preview", "", preview.Version},
			} {
				selected, err := newestRelease(items, host, tc.channel, tc.requested)
				if err != nil || selected.Version != tc.want {
					t.Errorf("%+v: got %q: %v", tc, selected.Version, err)
				}
			}
			if _, err := newestRelease(items, host, "stable", "162"); err == nil || err.Error() != "KERNEL_NOT_PUBLISHED" {
				t.Errorf("unexpected channel fallback: %v", err)
			}
		})
	}
}

type manifestTransport func(*http.Request) (*http.Response, error)

func (f manifestTransport) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func TestRemoteManifest(t *testing.T) {
	old := exampleManifest(t, exampleRelease("linux-x64", "152.0.7977.82.1"))
	empty := []byte(`{"version":1,"releases":[]}`)
	item := exampleRelease("linux-x64", "159.0.8154.112.1")
	current := exampleManifest(t, item)
	wrongHost := item
	wrongHost.URL = strings.Replace(wrongHost.URL, "linux-x64", "linux-arm64", 1)
	corrupt := item
	corrupt.SHA256 = "short"
	for _, tc := range []struct {
		name           string
		status         int
		body, fallback []byte
		want           string
		failure        error
	}{
		{"online", 200, current, old, item.Version, nil},
		{"offline", 0, nil, old, "152.0.7977.82.1", nil},
		{"server unavailable", 503, nil, old, "152.0.7977.82.1", nil},
		{"empty fallback", 0, nil, empty, "", errManifestUnavailable},
		{"empty publisher list", 200, empty, old, "", nil},
		{"invalid JSON", 200, []byte("{"), old, "", errInvalidManifest},
		{"duplicate release", 200, exampleManifest(t, item, item), old, "", errInvalidManifest},
		{"invalid checksum", 200, exampleManifest(t, corrupt), old, "", errInvalidManifest},
		{"invalid archive", 200, exampleManifest(t, wrongHost), old, "", errInvalidKernelURL},
		{"redirect", 302, nil, old, "", errInvalidManifest},
		{"oversized body", 200, append(current, bytes.Repeat([]byte(" "), manifestLimit)...), old, "", errInvalidManifest},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			transport := manifestTransport(func(r *http.Request) (*http.Response, error) {
				calls++
				deadline, ok := r.Context().Deadline()
				if r.Method != "GET" || r.URL.String() != "https://download.orbibrowser.com/kernels/releases-v1.json" || !ok || time.Until(deadline) > 10*time.Second {
					t.Fatalf("unexpected request: %s", r.URL)
				}
				if tc.status == 0 {
					return nil, errors.New("offline fixture")
				}
				return &http.Response{StatusCode: tc.status, Header: http.Header{"Location": {"https://example.invalid/not-followed"}}, Body: io.NopCloser(bytes.NewReader(tc.body))}, nil
			})
			items, err := loadReleases("", tc.fallback, transport)
			if !errors.Is(err, tc.failure) || calls != 1 {
				t.Fatalf("got err=%v calls=%d", err, calls)
			}
			if tc.want == "" && len(items) > 0 || tc.want != "" && (len(items) != 1 || items[0].Version != tc.want) {
				t.Fatal("wrong manifest selected")
			}
		})
	}
}

func TestLocalManifestPriority(t *testing.T) {
	host, err := releaseHost()
	if err != nil {
		t.Skip(err)
	}
	fixture := exampleRelease(host, "159.0.8154.112.1")
	fixture.URL = "https://mirror.example.invalid/kernel.zip"
	path := filepath.Join(t.TempDir(), "release.json")
	if err := os.WriteFile(path, exampleManifest(t, fixture), 0600); err != nil {
		t.Fatal(err)
	}
	offline := manifestTransport(func(*http.Request) (*http.Response, error) { t.Fatal("unexpected network request"); return nil, nil })
	if _, err := loadReleases(path, nil, offline); err != nil {
		t.Fatal(err)
	}
	if _, err := loadReleases("relative.json", nil, offline); !errors.Is(err, errInvalidManifest) {
		t.Fatal(err)
	}
	if err := fixture.validate(false); !errors.Is(err, errInvalidKernelURL) {
		t.Fatal("accepted a remote mirror", err)
	}
	fixture.URL = "http://mirror.example.invalid/kernel.zip"
	if err := fixture.validate(true); !errors.Is(err, errInvalidKernelURL) {
		t.Fatal("accepted plain HTTP outside loopback", err)
	}
	t.Setenv("ORBI_RELEASE_MANIFEST", path)
	selected, err := selectRelease("", "")
	if err != nil || selected.Host != host || selected.Version != fixture.Version {
		t.Fatal(selected, err)
	}
}

func TestLinuxCacheRoot(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("requires a POSIX home directory")
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("ORBI_CACHE_ROOT", "")
	for _, tc := range []struct{ xdg, base string }{
		{"", filepath.Join(home, ".cache")}, {"relative", filepath.Join(home, ".cache")}, {home, home},
	} {
		t.Setenv("XDG_CACHE_HOME", tc.xdg)
		dir, err := linuxCacheBase()
		if err != nil || dir != tc.base {
			t.Errorf("cache root %q: %s %v", tc.xdg, dir, err)
		}
	}
}

func TestProfileReleasePinning(t *testing.T) {
	host, err := releaseHost()
	if err != nil {
		t.Skip(err)
	}
	t.Setenv("ORBI_EXECUTABLE_PATH", "")
	t.Setenv("ORBI_CACHE_ROOT", t.TempDir())
	t.Setenv("ORBI_FONT_ROOT", t.TempDir())
	directory := t.TempDir()
	path := filepath.Join(t.TempDir(), "release.json")
	t.Setenv("ORBI_RELEASE_MANIFEST", path)
	// Use preverified local fixtures; only font requests may reach loopback.
	content := []byte("fixture-content")
	catalog := testCatalog(t, 1, []fontEntry{testEntry("alpha.ttf", content)})
	fontServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/fonts/windows/catalog" {
			w.Write(catalog)
			return
		}
		w.Write(content)
	}))
	defer fontServer.Close()
	t.Setenv("ORBI_FONT_BASE_URL", fontServer.URL)
	root, err := kernelCacheRoot()
	if err != nil {
		t.Fatal(err)
	}
	var items []releaseItem
	for _, v := range []string{"159.0.1.2.4", "160.0.1.2.2", "159.0.1.2.2"} {
		item := exampleRelease(host, v)
		item.URL = fontServer.URL + "/unused.zip"
		dir := filepath.Join(root, kernelDirName(host, item))
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
		exe := filepath.Join(dir, item.Executable)
		if err := os.WriteFile(exe, content, 0700); err != nil {
			t.Fatal(err)
		}
		item.ExecutableSHA256, err = digestFile(exe)
		if err != nil {
			t.Fatal(err)
		}
		items = append(items, item)
	}
	if err := os.WriteFile(path, exampleManifest(t, items...), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := writeEnvironment(directory, Environment{Version: 1, TargetPlatform: "windows", KernelVersion: "159.0.1.2.1"}); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ requested, want string }{
		{"159.0.1.2.2", "159.0.1.2.2"}, {"", "159.0.1.2.4"}, {"159.0.1.2.2", ""}, {"160", ""},
	} {
		got, err := prepareRuntime(Options{Profile: "fixture", BrowserVersion: tc.requested}, directory, false)
		if tc.want == "" {
			if err == nil || !strings.HasPrefix(err.Error(), "ENV_KERNEL_MISMATCH:") {
				t.Fatal("expected version mismatch", err)
			}
		} else if err != nil || !strings.Contains(got.executable, tc.want) {
			t.Fatal(tc, got, err)
		}
	}
	env, err := readEnvironment(directory)
	if err != nil || env == nil || env.KernelVersion != "159.0.1.2.4" {
		t.Fatal("profile lost its version", env, err)
	}
}

func TestKernelArchiveFileModes(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("requires POSIX mode bits")
	}
	var data bytes.Buffer
	w := zip.NewWriter(&data)
	add := func(name, body string, mode os.FileMode) {
		t.Helper()
		header := &zip.FileHeader{Name: name, Method: zip.Store}
		header.SetMode(mode)
		entry, err := w.CreateHeader(header)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(entry, body); err != nil {
			t.Fatal(err)
		}
	}
	add("Browser", "browser", 0755)
	add("Framework/Versions/A/helper", "helper", 0755)
	add("Framework/data", "data", 0644)
	if runtime.GOOS == "darwin" {
		add("Framework/Versions/Current", "A", os.ModeSymlink|0777)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	archive := filepath.Join(t.TempDir(), "bundle.zip")
	if err := os.WriteFile(archive, data.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err := extractKernelArchive(archive, dir, "Browser"); err != nil {
		t.Fatal(err)
	}
	for name, executable := range map[string]bool{"Browser": true, "Framework/Versions/A/helper": true, "Framework/data": false} {
		info, err := os.Stat(filepath.Join(dir, name))
		if err != nil || (info.Mode().Perm()&0100 != 0) != executable {
			t.Errorf("wrong file mode for %s: %v", name, err)
		}
	}
	if runtime.GOOS == "darwin" {
		// Exercise the Linux extraction path on macOS with the same regular entries.
		reader, err := zip.NewReader(bytes.NewReader(data.Bytes()), int64(data.Len()))
		if err != nil {
			t.Fatal(err)
		}
		portable := t.TempDir()
		if err := extractPortableArchive(reader.File[:3], portable, "Browser"); err != nil {
			t.Fatal(err)
		}
		if info, err := os.Stat(filepath.Join(portable, "Framework/Versions/A/helper")); err != nil || info.Mode()&0100 == 0 {
			t.Error("helper lost its executable permission", err)
		}
		if target, err := os.Readlink(filepath.Join(dir, "Framework/Versions/Current")); err != nil || target != "A" {
			t.Error("framework symlink lost", err)
		}
	}
}
