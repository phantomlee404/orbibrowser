package orbibrowser

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
)

var invalidSession = errors.New("INVALID_CDP_SESSION")

func readSmall(path string, max int64) ([]byte, error) {
	st, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !st.Mode().IsRegular() || st.Size() > max {
		return nil, invalidSession
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(st, opened) {
		return nil, invalidSession
	}
	b, err := io.ReadAll(io.LimitReader(f, max+1))
	if int64(len(b)) > max {
		return nil, invalidSession
	}
	return b, err
}

// Connect reattaches to an existing named, detached instance.
func Connect(profile string) (*Instance, error) {
	dir, err := profilePath(profile, false)
	if err != nil {
		return nil, err
	}
	return coreRequest(context.Background(), "browser.connect", object{"profile": profile, "root": filepath.Dir(dir)}, nil, "", true)
}
