//go:build !windows

package orbibrowser

import (
	"net"
	"os"
	"os/exec"
	"syscall"
)

func private(st os.FileInfo) bool {
	return st.Mode().Perm()&0077 == 0 && int(st.Sys().(*syscall.Stat_t).Uid) == os.Geteuid()
}

func listen(id string) (net.Listener, error) {
	path := "/tmp/orbi-" + id
	l, err := net.Listen("unix", path)
	if err != nil {
		return nil, err
	}
	if err = os.Chmod(path, 0600); err != nil {
		l.Close()
		return nil, err
	}
	return l, nil
}

func inherit(cmd *exec.Cmd, reader, output *os.File) error {
	if reader == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	} else {
		cmd.ExtraFiles = []*os.File{reader, output}
	}
	return nil
}
