package orbibrowser

import (
	"context"
	"errors"
	"net"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

func dialCore(ctx context.Context, home string) (net.Conn, error) {
	data, err := readSmall(filepath.Join(home, "pipe"), 32)
	if err != nil || !validID.Match(data) {
		return nil, errors.New("INVALID_CORE_ENDPOINT")
	}
	dial, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	return winio.DialPipeContext(dial, "\\\\.\\pipe\\orbi-core-"+string(data))
}

func detachCore(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.DETACHED_PROCESS}
}
