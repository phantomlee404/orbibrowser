//go:build !windows

package orbibrowser

import (
	"os"
	"syscall"
)

func private(st os.FileInfo) bool {
	return st.Mode().Perm()&0077 == 0 && int(st.Sys().(*syscall.Stat_t).Uid) == os.Geteuid()
}
