package orbibrowser_test

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/phantomlee404/orbibrowser/go"
)

func TestLifecycleValidation(t *testing.T) {
	if _, err := orbibrowser.Launch(orbibrowser.Options{Detached: true}); err == nil || err.Error() != "INVALID_LIFECYCLE" {
		t.Fatal(err)
	}
	for _, name := range []string{"..", "a/b", "a\\b", " name", "abc\x00"} {
		if _, err := orbibrowser.Connect(name); err == nil || err.Error() != "INVALID_PROFILE_NAME" {
			t.Fatal(name, err)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := orbibrowser.LaunchContext(ctx, orbibrowser.Options{}); err != context.Canceled {
		t.Fatal(err)
	}
}

func desktop(t *testing.T) {
	t.Helper()
	if os.Getenv("ORBI_EXECUTABLE_PATH") == "" {
		t.Skip("set ORBI_EXECUTABLE_PATH for a desktop test")
	}
	root := filepath.Join(t.TempDir(), "profiles")
	t.Setenv("ORBI_PROFILE_ROOT", root)
	temp := t.TempDir()
	for _, key := range []string{"TMPDIR", "TEMP", "TMP"} {
		t.Setenv(key, temp)
	}
}

func TestCancelDuringLaunch(t *testing.T) {
	desktop(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v2/launch" {
			t.Error("unexpected license request")
		}
		io.Copy(io.Discard, r.Body)
		cancel() // The native process connected and is waiting for its grant.
		select {
		case <-r.Context().Done():
		case <-time.After(3 * time.Second):
			t.Error("launch request survived cancellation")
		}
	}))
	defer server.Close()
	t.Setenv("ORBI_LICENSE_ORIGIN", server.URL)
	t.Setenv("ORBI_LICENSE_KEY", "orbi_"+strings.Repeat("c", 64))
	b, err := orbibrowser.LaunchContext(ctx, orbibrowser.Options{})
	if b != nil {
		b.Close()
		t.Fatal("unexpected browser after cancellation")
	}
	if err != context.Canceled {
		t.Fatal(err)
	}
	if files, err := filepath.Glob(filepath.Join(os.TempDir(), "orbibrowser-go-*")); err != nil || len(files) != 0 {
		t.Fatal("abandoned temporary profile", err)
	}
}

func TestBrowser(t *testing.T) {
	desktop(t)
	instance, err := orbibrowser.Launch()
	if err != nil {
		t.Fatal(err)
	}
	defer instance.Close()
	u, err := url.Parse(instance.WSEndpoint)
	if err != nil || u.Scheme != "ws" || u.Hostname() != "127.0.0.1" || instance.Port == 0 || instance.PID <= 1 {
		t.Fatal("invalid endpoint")
	}
	client := http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{Proxy: nil}}
	res, err := client.Get(instance.CDPURL + "/json/list")
	if err != nil {
		t.Fatal(err)
	}
	var pages []struct{ Type string }
	err = json.NewDecoder(res.Body).Decode(&pages)
	res.Body.Close()
	if err != nil || len(pages) == 0 {
		t.Fatal("no targets", err)
	}
	if err := instance.Close(); err != nil {
		t.Fatal(err)
	}
	if err := instance.Close(); err != nil {
		t.Fatal(err)
	}
	if files, _ := filepath.Glob(filepath.Join(os.TempDir(), "orbibrowser-go-*")); len(files) != 0 {
		t.Fatal("temporary profile survived close")
	}
	if _, err := client.Get(instance.CDPURL + "/json/version"); err == nil {
		t.Fatal("browser still listening")
	}

	b, err := orbibrowser.Launch(orbibrowser.Options{Profile: "café", Detached: true})
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	if duplicate, err := orbibrowser.Launch(orbibrowser.Options{Profile: "cafe\u0301"}); err == nil {
		duplicate.Close()
		t.Fatal("second owner admitted")
	} else if err.Error() != "PROFILE_BUSY" && err.Error() != "CONCURRENCY_LIMIT" {
		t.Fatal(err)
	}
	attached, err := orbibrowser.Connect("cafe\u0301")
	if err != nil || attached.PID != b.PID || attached.WSEndpoint != b.WSEndpoint {
		t.Fatal("reconnect failed", err)
	}
	if err = attached.Close(); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		reopened, err := orbibrowser.Launch(orbibrowser.Options{Profile: "café"})
		if err == nil {
			if err = reopened.Close(); err != nil {
				t.Fatal(err)
			}
			break
		}
		if err.Error() != "PROFILE_BUSY" || time.Now().After(deadline) {
			t.Fatal(err)
		}
		time.Sleep(100 * time.Millisecond)
	}
}
