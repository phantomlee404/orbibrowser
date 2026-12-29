package orbibrowser

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func TestInvalidExplicitCore(t *testing.T) {
	for _, path := range []string{"", "relative", t.TempDir()} {
		t.Setenv("ORBI_CORE_PATH", path)
		if _, err := useCore(); err == nil || err.Error() != "INVALID_CORE_PATH" {
			t.Fatal("invalid Core override selected legacy launcher")
		}
	}
}

func TestCoreLifecycle(t *testing.T) {
	path := os.Getenv("ORBI_CORE_PATH")
	if path == "" {
		t.Skip("set ORBI_CORE_PATH and build the lifecycle fixture")
	}
	name := "lifecycle_fixture"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	fixture := filepath.Join(filepath.Dir(path), "examples", name)
	if !isRegularFile(fixture) {
		t.Skip("build the lifecycle fixture next to the development Core")
	}
	params := func(mode string) object {
		return object{"executable": fixture, "headless": true, "request": object{
			"stableOptions": object{}, "runtime": object{"fixture": mode}, "observation": object{},
		}}
	}
	ctx := context.Background()
	b, err := coreRequest(ctx, "browser.launch", params(""), nil, "-", false)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	if b.Port < 1 || b.PID < 2 || b.WSEndpoint == "" {
		t.Fatal("missing endpoint")
	}
	timeout, cancel := context.WithTimeout(ctx, 200*time.Millisecond)
	defer cancel()
	if _, err = coreRequest(timeout, "browser.launch", params("stall"), nil, "-", false); err == nil || !errors.Is(timeout.Err(), context.DeadlineExceeded) {
		t.Fatal("launch was not canceled", err)
	}
	if _, err = coreRequest(ctx, "browser.launch", params("reject"), nil, "-", false); err == nil || err.Error() != "FIXTURE_REJECTED" {
		t.Fatal("rejection did not propagate", err)
	}
	if err = b.Close(); err != nil {
		t.Fatal(err)
	}
	if err = b.Close(); err != nil {
		t.Fatal(err)
	}
}
