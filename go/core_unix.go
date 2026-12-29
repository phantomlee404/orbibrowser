//go:build !windows

package orbibrowser

import (
	"context"
	"net"
	"os/exec"
	"path/filepath"
	"syscall"
)

func dialCore(ctx context.Context, home string) (net.Conn, error) {
	return (&net.Dialer{}).DialContext(ctx, "unix", filepath.Join(home, "core.sock"))
}

func detachCore(cmd *exec.Cmd) { cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true} }
