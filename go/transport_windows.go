package orbibrowser

import (
	"fmt"
	"net"
	"os"
	"os/exec"
	"syscall"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

func private(st os.FileInfo) bool { return st.Mode()&os.ModeSymlink == 0 }

func listen(id string) (net.Listener, error) {
	u, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return nil, err
	}
	return winio.ListenPipe(`\\.\pipe\orbi-`+id, &winio.PipeConfig{
		SecurityDescriptor: "D:P(A;;GA;;;" + u.User.Sid.String() + ")",
	})
}

func inherit(cmd *exec.Cmd, reader, output *os.File) error {
	cmd.Args = append(cmd.Args, "--do-not-de-elevate")
	attr := &syscall.SysProcAttr{}
	cmd.SysProcAttr = attr
	if reader == nil {
		attr.CreationFlags = windows.DETACHED_PROCESS
		return nil
	}
	for _, file := range []*os.File{reader, output} {
		h := syscall.Handle(file.Fd())
		if err := syscall.SetHandleInformation(h, syscall.HANDLE_FLAG_INHERIT, syscall.HANDLE_FLAG_INHERIT); err != nil {
			return err
		}
		attr.AdditionalInheritedHandles = append(attr.AdditionalInheritedHandles, h)
	}
	cmd.Args = append(cmd.Args, fmt.Sprintf("--remote-debugging-io-pipes=%d,%d", reader.Fd(), output.Fd()))
	return nil
}
